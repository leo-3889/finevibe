import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const sentMessages: Array<{ msg: unknown }> = [];

vi.mock('./webrtc-utils.js', () => ({
  ICE_CONFIG: {},
  sendMessage: vi.fn((_dc: unknown, msg: unknown) => {
    sentMessages.push({ msg });
  }),
  waitForIceGathering: vi.fn(async () => {}),
  encodeConnectionCode: vi.fn(async () => 'encoded-offer'),
  decodeConnectionCode: vi.fn(async () => ({ type: 'answer', sdp: 'v=0' })),
}));

vi.mock('./share-crypto.js', () => ({
  validateShareKey: (key: string) => /^[0-9a-f]{32}$/i.test(key) ? null : 'Invalid share key',
  generateChallenge: vi.fn(() => new Uint8Array(32).fill(7)),
  computeChallengeResponse: vi.fn(async () => 'expected-response'),
  bytesToHex: vi.fn(() => 'deadbeef'),
  hexToBytes: vi.fn((h: string) => new Uint8Array([h.length])),
}));

const terminalMock = {
  cols: 80,
  rows: 24,
  loadAddon: vi.fn(),
};

vi.mock('../components/terminal-pane.js', () => ({
  getTerminalInstance: vi.fn((sessionId: string) => {
    if (sessionId === 'missing') return undefined;
    return {
      terminal: terminalMock,
      sessionId: 'remote-session-name',
    };
  }),
}));

const serializeReturn = { value: 'short-scrollback' };
vi.mock('@xterm/addon-serialize', () => ({
  SerializeAddon: class {
    serialize() {
      return serializeReturn.value;
    }
    dispose() {}
  },
}));

import {
  startShare,
  stopShare,
  broadcastData,
  broadcastResize,
  isSharing,
  isConnected,
  getShareMode,
  _resetForTesting,
  _pendingForTesting,
} from './peer-host.js';

interface FakeDC {
  send: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  readyState: 'open' | 'closed';
  bufferedAmount: number;
  onopen: (() => void) | null;
  onmessage: ((ev: { data: string }) => void) | null;
  onclose: (() => void) | null;
  onbufferedamountlow: (() => void) | null;
}

interface FakePC {
  createDataChannel: ReturnType<typeof vi.fn>;
  createOffer: ReturnType<typeof vi.fn>;
  setLocalDescription: ReturnType<typeof vi.fn>;
  setRemoteDescription: ReturnType<typeof vi.fn>;
  localDescription: RTCSessionDescription;
  close: ReturnType<typeof vi.fn>;
  oniceconnectionstatechange: (() => void) | null;
  iceConnectionState: RTCIceConnectionState;
}

let lastPc: FakePC | null = null;
let lastDc: FakeDC | null = null;
const ptyWrite = vi.fn();

beforeEach(() => {
  serializeReturn.value = 'short-scrollback';
  _resetForTesting();
  sentMessages.length = 0;

  ptyWrite.mockReset();
  vi.stubGlobal('window', { finevibe: { pty: { write: ptyWrite } } });

  class FakeRTCPeerConnection {
    iceConnectionState: RTCIceConnectionState = 'new';
    oniceconnectionstatechange: (() => void) | null = null;
    localDescription = { type: 'offer', sdp: 'v=0' } as unknown as RTCSessionDescription;
    createDataChannel = vi.fn(() => {
      const dc: FakeDC = {
        send: vi.fn(),
        close: vi.fn(),
        readyState: 'open',
        bufferedAmount: 0,
        onopen: null,
        onmessage: null,
        onclose: null,
        onbufferedamountlow: null,
      };
      lastDc = dc;
      return dc;
    });
    createOffer = vi.fn(async () => ({ type: 'offer', sdp: 'v=0' }));
    setLocalDescription = vi.fn(async () => {});
    setRemoteDescription = vi.fn(async () => {});
    close = vi.fn();
    constructor() {
      lastPc = this as unknown as FakePC;
    }
  }

  (globalThis as unknown as { RTCPeerConnection: unknown }).RTCPeerConnection = FakeRTCPeerConnection;
  (globalThis as unknown as { RTCSessionDescription: unknown }).RTCSessionDescription = class {
    constructor(public init: RTCSessionDescriptionInit) {}
  };
});

afterEach(() => {
  vi.useRealTimers();
  lastPc = null;
  lastDc = null;
});

function deliver(msg: unknown): void {
  lastDc!.onmessage?.({ data: JSON.stringify(msg) });
}

describe('startShare', () => {
  it('rejects short sharing keys before opening a peer', () => {
    expect(() => startShare('s1', 'readonly', '1234')).toThrow(/share key/i);
  });

  it('throws when no terminal instance is available', () => {
    expect(() => startShare('missing', 'readonly', '0123456789abcdef0123456789abcdef')).toThrow(/No terminal instance/);
  });

  it('sends an auth-challenge when the data channel opens', () => {
    startShare('s1', 'readonly', '0123456789abcdef0123456789abcdef');
    lastDc!.onopen?.();
    expect(sentMessages[0].msg).toMatchObject({ type: 'auth-challenge', challenge: 'deadbeef' });
    expect(isSharing('s1')).toBe(true);
    expect(getShareMode('s1')).toBe('readonly');
    expect(isConnected('s1')).toBe(false);
  });

  it('emits onConnected + sends init once auth succeeds', async () => {
    const handle = startShare('s1', 'readwrite', '0123456789abcdef0123456789abcdef');
    const connectedCb = vi.fn();
    handle.onConnected(connectedCb);
    lastDc!.onopen?.();
    deliver({ type: 'auth-response', response: 'expected-response' });
    // computeChallengeResponse is mocked async
    await new Promise((r) => setTimeout(r, 0));
    expect(sentMessages.some((s) => (s.msg as { type: string }).type === 'auth-result')).toBe(true);
    const initMsg = sentMessages.find((s) => (s.msg as { type: string }).type === 'init');
    expect(initMsg).toBeDefined();
    expect((initMsg!.msg as { scrollback: string }).scrollback).toBe('short-scrollback');
    expect(connectedCb).toHaveBeenCalled();
  });

  it('chunks scrollback by serialized byte size over the send budget (C3RP-04)', async () => {
    // 250 KB of ASCII exceeds the 200 KB serialized budget; the old
    // 64 KiB UTF-16-unit chunking let ESC-dense JSON blow past the
    // ~256 KB Chromium SCTP message cap.
    serializeReturn.value = 'x'.repeat(250 * 1024);
    startShare('s1', 'readonly', '0123456789abcdef0123456789abcdef');
    lastDc!.onopen?.();
    deliver({ type: 'auth-response', response: 'expected-response' });
    await new Promise((r) => setTimeout(r, 0));
    const initMsg = sentMessages.find((s) => (s.msg as { type: string }).type === 'init');
    expect(initMsg).toBeDefined();
    // init message carries no scrollback; data messages chunk under budget
    expect((initMsg!.msg as { scrollback: string }).scrollback).toBe('');
    const dataMsgs = sentMessages.filter((s) => (s.msg as { type: string }).type === 'data');
    expect(dataMsgs.length).toBe(2);
    const encoder = new TextEncoder();
    for (const d of dataMsgs) {
      expect(encoder.encode(JSON.stringify(d.msg)).length).toBeLessThanOrEqual(200 * 1024);
    }
  });

  it('fires authFailed and stops on wrong response', async () => {
    const handle = startShare('s1', 'readonly', '0123456789abcdef0123456789abcdef');
    const authFailed = vi.fn();
    handle.onAuthFailed(authFailed);
    lastDc!.onopen?.();
    deliver({ type: 'auth-response', response: 'wrong' });
    await new Promise((r) => setTimeout(r, 0));
    expect(authFailed).toHaveBeenCalledWith('Passphrase mismatch');
    expect(isSharing('s1')).toBe(false);
  });

  it('fires authFailed on auth timeout', async () => {
    vi.useFakeTimers();
    const handle = startShare('s1', 'readonly', '0123456789abcdef0123456789abcdef');
    const authFailed = vi.fn();
    handle.onAuthFailed(authFailed);
    lastDc!.onopen?.();
    vi.advanceTimersByTime(10_000);
    expect(authFailed).toHaveBeenCalledWith('Authentication timed out');
    expect(isSharing('s1')).toBe(false);
  });

  it('ignores non-auth messages before verification', () => {
    startShare('s1', 'readwrite', '0123456789abcdef0123456789abcdef');
    lastDc!.onopen?.();
    sentMessages.length = 0;
    deliver({ type: 'input', payload: 'rm -rf /' });
    expect(ptyWrite).not.toHaveBeenCalled();
  });

  it('forwards input to pty after verification in readwrite mode', async () => {
    startShare('s1', 'readwrite', '0123456789abcdef0123456789abcdef');
    lastDc!.onopen?.();
    deliver({ type: 'auth-response', response: 'expected-response' });
    await new Promise((r) => setTimeout(r, 0));
    deliver({ type: 'input', payload: 'ls' });
    expect(ptyWrite).toHaveBeenCalledWith('s1', 'ls');
  });

  it('does not forward input in readonly mode', async () => {
    startShare('s1', 'readonly', '0123456789abcdef0123456789abcdef');
    lastDc!.onopen?.();
    deliver({ type: 'auth-response', response: 'expected-response' });
    await new Promise((r) => setTimeout(r, 0));
    deliver({ type: 'input', payload: 'ls' });
    expect(ptyWrite).not.toHaveBeenCalled();
  });

  // C5R-07: the guest is untrusted input; a non-string payload must be
  // refused before pty.write, the same protocol rigor decodeConnectionCode
  // applies on the offer/answer leg.
  it('drops input messages whose payload is not a string', async () => {
    startShare('s1', 'readwrite', '0123456789abcdef0123456789abcdef');
    lastDc!.onopen?.();
    deliver({ type: 'auth-response', response: 'expected-response' });
    await new Promise((r) => setTimeout(r, 0));
    deliver({ type: 'input', payload: 42 });
    deliver({ type: 'input', payload: { cmd: 'rm' } });
    expect(ptyWrite).not.toHaveBeenCalled();
    deliver({ type: 'input', payload: 'ls' });
    expect(ptyWrite).toHaveBeenCalledWith('s1', 'ls');
  });

  it('resets missedPongs when a pong is received', async () => {
    vi.useFakeTimers();
    startShare('s1', 'readonly', '0123456789abcdef0123456789abcdef');
    lastDc!.onopen?.();
    deliver({ type: 'auth-response', response: 'expected-response' });
    // Flush the async auth promise microtask
    await Promise.resolve();
    await Promise.resolve();
    // Advance 30s to trigger a ping (missedPongs becomes 1)
    vi.advanceTimersByTime(30_000);
    deliver({ type: 'pong' });
    // Two more intervals: missedPongs 0→1→2, still <= 3 → still sharing
    vi.advanceTimersByTime(30_000);
    vi.advanceTimersByTime(30_000);
    expect(isSharing('s1')).toBe(true);
  });

  it('disconnects after MAX_MISSED_PONGS exceeded', async () => {
    vi.useFakeTimers();
    startShare('s1', 'readonly', '0123456789abcdef0123456789abcdef');
    lastDc!.onopen?.();
    deliver({ type: 'auth-response', response: 'expected-response' });
    await Promise.resolve();
    await Promise.resolve();
    // 4 intervals with no pongs → missedPongs goes 1,2,3,4 → 4 > 3 → stop
    for (let i = 0; i < 4; i++) vi.advanceTimersByTime(30_000);
    expect(isSharing('s1')).toBe(false);
  });
});

describe('broadcast / query helpers', () => {
  it('broadcastData is a no-op when not connected', () => {
    broadcastData('s1', 'hello');
    expect(sentMessages).toHaveLength(0);
  });

  it('broadcastData sends when connected', async () => {
    startShare('s1', 'readonly', '0123456789abcdef0123456789abcdef');
    lastDc!.onopen?.();
    sentMessages.length = 0;
    broadcastData('s1', 'hello');
    expect(sentMessages).toHaveLength(0);
    deliver({ type: 'auth-response', response: 'expected-response' });
    await Promise.resolve();
    sentMessages.length = 0;
    broadcastData('s1', 'hello');
    expect(sentMessages).toContainEqual({ msg: { type: 'data', payload: 'hello' } });
  });

  it('broadcastResize is a no-op when not connected', () => {
    broadcastResize('s1', 80, 24);
    expect(sentMessages).toHaveLength(0);
  });

  it('broadcastResize sends when connected', async () => {
    startShare('s1', 'readonly', '0123456789abcdef0123456789abcdef');
    lastDc!.onopen?.();
    sentMessages.length = 0;
    broadcastResize('s1', 100, 30);
    expect(sentMessages).toHaveLength(0);
    deliver({ type: 'auth-response', response: 'expected-response' });
    await Promise.resolve();
    sentMessages.length = 0;
    broadcastResize('s1', 100, 30);
    expect(sentMessages).toContainEqual({ msg: { type: 'resize', cols: 100, rows: 30 } });
  });

  it('isSharing/isConnected/getShareMode return defaults for unknown session', () => {
    expect(isSharing('nope')).toBe(false);
    expect(isConnected('nope')).toBe(false);
    expect(getShareMode('nope')).toBeNull();
  });
});

describe('stopShare', () => {
  it('cleans up an unauthenticated share without sending session frames', () => {
    startShare('s1', 'readonly', '0123456789abcdef0123456789abcdef');
    lastDc!.onopen?.();
    sentMessages.length = 0;
    stopShare('s1');
    expect(sentMessages).toHaveLength(0);
    expect(isSharing('s1')).toBe(false);
  });

  it('is a no-op for unknown session', () => {
    expect(() => stopShare('nope')).not.toThrow();
  });

  it('closes existing share when startShare is called on the same sessionId', () => {
    startShare('s1', 'readonly', '0123456789abcdef0123456789abcdef');
    const firstDc = lastDc!;
    lastDc!.onopen?.();
    startShare('s1', 'readwrite', '0123456789abcdef0123456789abcdef');
    expect(firstDc.close).toHaveBeenCalled();
    expect(getShareMode('s1')).toBe('readwrite');
  });
});

describe('getOffer / acceptAnswer', () => {
  it('getOffer produces the encoded offer', async () => {
    const handle = startShare('s1', 'readonly', '0123456789abcdef0123456789abcdef');
    const offer = await handle.getOffer();
    expect(offer).toBe('encoded-offer');
  });

  it('acceptAnswer decodes and sets the remote description', async () => {
    const handle = startShare('s1', 'readonly', '0123456789abcdef0123456789abcdef');
    await handle.acceptAnswer('answer-code');
    expect(lastPc!.setRemoteDescription).toHaveBeenCalled();
  });
});

describe('ICE disconnect', () => {
  it('fires onDisconnected when ICE transitions to failed', () => {
    const handle = startShare('s1', 'readonly', '0123456789abcdef0123456789abcdef');
    const onDisc = vi.fn();
    handle.onDisconnected(onDisc);
    lastDc!.onopen?.();
    (lastPc as unknown as { iceConnectionState: RTCIceConnectionState }).iceConnectionState = 'failed';
    lastPc!.oniceconnectionstatechange?.();
    expect(onDisc).toHaveBeenCalledTimes(1);
  });
});

describe('native resource teardown', () => {
  const KEY = '0123456789abcdef0123456789abcdef';

  it('tears down ICE disconnected only after the C5R-02 grace expires', async () => {
    vi.useFakeTimers();
    const handle = startShare('s1', 'readonly', KEY);
    const onDisc = vi.fn();
    handle.onDisconnected(onDisc);
    const dc = lastDc!;
    const pc = lastPc!;
    lastDc!.onopen?.();
    deliver({ type: 'auth-response', response: 'expected-response' });
    await vi.advanceTimersByTimeAsync(0); // complete the auth handshake
    pc.iceConnectionState = 'disconnected';
    pc.oniceconnectionstatechange?.();
    // Chromium self-recovers from transient ICE disconnects — no teardown yet.
    expect(dc.close).not.toHaveBeenCalled();
    expect(pc.close).not.toHaveBeenCalled();
    expect(onDisc).not.toHaveBeenCalled();
    expect(isSharing('s1')).toBe(true);
    vi.advanceTimersByTime(15_000);
    expect(dc.close).toHaveBeenCalledTimes(1);
    expect(pc.close).toHaveBeenCalledTimes(1);
    expect(onDisc).toHaveBeenCalledTimes(1);
    expect(isSharing('s1')).toBe(false);
  });

  it('ICE recovery within the grace window keeps the share alive (C5R-02)', async () => {
    vi.useFakeTimers();
    const handle = startShare('s1', 'readonly', KEY);
    const onDisc = vi.fn();
    handle.onDisconnected(onDisc);
    const dc = lastDc!;
    const pc = lastPc!;
    lastDc!.onopen?.();
    deliver({ type: 'auth-response', response: 'expected-response' });
    await vi.advanceTimersByTimeAsync(0);
    pc.iceConnectionState = 'disconnected';
    pc.oniceconnectionstatechange?.();
    pc.iceConnectionState = 'connected';
    pc.oniceconnectionstatechange?.();
    vi.advanceTimersByTime(60_000);
    expect(dc.close).not.toHaveBeenCalled();
    expect(pc.close).not.toHaveBeenCalled();
    expect(onDisc).not.toHaveBeenCalled();
    expect(isSharing('s1')).toBe(true);
  });

  it('closes both natives and fires one notification on ICE failed', () => {
    const handle = startShare('s1', 'readonly', KEY);
    const onDisc = vi.fn();
    handle.onDisconnected(onDisc);
    const dc = lastDc!;
    const pc = lastPc!;
    lastDc!.onopen?.();
    pc.iceConnectionState = 'failed';
    pc.oniceconnectionstatechange?.();
    expect(dc.close).toHaveBeenCalledTimes(1);
    expect(pc.close).toHaveBeenCalledTimes(1);
    expect(onDisc).toHaveBeenCalledTimes(1);
    expect(isSharing('s1')).toBe(false);
  });

  it('closes both natives when the data channel closes', () => {
    const handle = startShare('s1', 'readonly', KEY);
    const onDisc = vi.fn();
    handle.onDisconnected(onDisc);
    const dc = lastDc!;
    const pc = lastPc!;
    lastDc!.onopen?.();
    dc.onclose?.();
    expect(dc.close).toHaveBeenCalledTimes(1);
    expect(pc.close).toHaveBeenCalledTimes(1);
    expect(onDisc).toHaveBeenCalledTimes(1);
    expect(isSharing('s1')).toBe(false);
  });

  it('closes both natives on passphrase mismatch', async () => {
    const handle = startShare('s1', 'readonly', KEY);
    const authFailed = vi.fn();
    handle.onAuthFailed(authFailed);
    const dc = lastDc!;
    const pc = lastPc!;
    lastDc!.onopen?.();
    deliver({ type: 'auth-response', response: 'wrong' });
    await new Promise((r) => setTimeout(r, 0));
    expect(authFailed).toHaveBeenCalledWith('Passphrase mismatch');
    expect(dc.close).toHaveBeenCalledTimes(1);
    expect(pc.close).toHaveBeenCalledTimes(1);
    expect(isSharing('s1')).toBe(false);
  });

  it('closes both natives on auth timeout', () => {
    vi.useFakeTimers();
    const handle = startShare('s1', 'readonly', KEY);
    const authFailed = vi.fn();
    handle.onAuthFailed(authFailed);
    const dc = lastDc!;
    const pc = lastPc!;
    lastDc!.onopen?.();
    vi.advanceTimersByTime(10_000);
    expect(authFailed).toHaveBeenCalledWith('Authentication timed out');
    expect(dc.close).toHaveBeenCalledTimes(1);
    expect(pc.close).toHaveBeenCalledTimes(1);
    expect(isSharing('s1')).toBe(false);
  });

  it('explicit stop closes both natives exactly once', () => {
    startShare('s1', 'readonly', KEY);
    const dc = lastDc!;
    const pc = lastPc!;
    lastDc!.onopen?.();
    stopShare('s1');
    expect(dc.close).toHaveBeenCalledTimes(1);
    expect(pc.close).toHaveBeenCalledTimes(1);
    expect(isSharing('s1')).toBe(false);
    // A second stop is a no-op: no double close.
    stopShare('s1');
    expect(dc.close).toHaveBeenCalledTimes(1);
    expect(pc.close).toHaveBeenCalledTimes(1);
  });

  it('replacing a share closes the old natives and keeps the new share', () => {
    startShare('s1', 'readonly', KEY);
    const oldDc = lastDc!;
    const oldPc = lastPc!;
    startShare('s1', 'readwrite', KEY);
    const newDc = lastDc!;
    const newPc = lastPc!;
    expect(oldDc.close).toHaveBeenCalledTimes(1);
    expect(oldPc.close).toHaveBeenCalledTimes(1);
    expect(newDc.close).not.toHaveBeenCalled();
    expect(newPc.close).not.toHaveBeenCalled();
    expect(isSharing('s1')).toBe(true);
    expect(getShareMode('s1')).toBe('readwrite');
  });

  it('ignores a late close event from a replaced peer', () => {
    startShare('s1', 'readonly', KEY);
    const oldDc = lastDc!;
    // Capture the old peer's disconnect handler before replacement detaches it.
    const lateClose = oldDc.onclose;
    startShare('s1', 'readwrite', KEY);
    const newDc = lastDc!;
    const newPc = lastPc!;
    // Simulate the old peer's close event arriving after replacement.
    lateClose?.();
    expect(newDc.close).not.toHaveBeenCalled();
    expect(newPc.close).not.toHaveBeenCalled();
    expect(isSharing('s1')).toBe(true);
    expect(getShareMode('s1')).toBe('readwrite');
  });

  it('closes each native exactly once when close events fire recursively', () => {
    const handle = startShare('s1', 'readonly', KEY);
    const onDisc = vi.fn();
    handle.onDisconnected(onDisc);
    const dc = lastDc!;
    const pc = lastPc!;
    lastDc!.onopen?.();
    // Capture both terminal handlers before the first one detaches them.
    const onclose = dc.onclose;
    const onIce = pc.oniceconnectionstatechange;
    onclose?.();
    pc.iceConnectionState = 'failed';
    onIce?.();
    expect(dc.close).toHaveBeenCalledTimes(1);
    expect(pc.close).toHaveBeenCalledTimes(1);
    expect(onDisc).toHaveBeenCalledTimes(1);
    expect(isSharing('s1')).toBe(false);
  });

  it('stopShare fires the disconnect notification (C3RP-02)', () => {
    // Pre-fix the detached onclose made every stopShare-reached teardown
    // silent: the share badge claimed a live viewer forever.
    const handle = startShare('s1', 'readonly', KEY);
    const onDisc = vi.fn();
    handle.onDisconnected(onDisc);
    lastDc!.onopen?.();
    stopShare('s1');
    expect(onDisc).toHaveBeenCalledTimes(1);
    expect(isSharing('s1')).toBe(false);
  });
});

// Share-path redundant-encode cut: pending pieces carry their exact UTF-8
// byte size (computed once by the chunker) instead of every accounting site
// re-encoding the piece through TextEncoder. These tests pin
// carried size === utf8ByteLength(piece) on all three branches: enqueue,
// readonly shed, drain.
describe('carried piece sizes (share-path redundant-encode cut)', () => {
  const KEY = '0123456789abcdef0123456789abcdef';
  const CHUNK_BUDGET = 200 * 1024 - 64; // DATA_CHUNK_BUDGET
  const MAX_PENDING = 4 * 1024 * 1024; // MAX_PENDING_BYTES
  const encoder = new TextEncoder();

  // Cycle through 1/2/3/4-byte UTF-8 code points (ASCII, U+00E9, U+20AC,
  // U+1F600) with an ASCII marker prefix per chunk.
  function mixedChunk(seed: number, units: number): string {
    const chars = ['a', '\u00e9', '\u20ac', '\u{1F600}'];
    let s = `b${seed}-`;
    for (let i = 0; i < units; i++) s += chars[(i + seed) % 4];
    return s;
  }

  async function authed(mode: 'readonly' | 'readwrite'): Promise<FakeDC> {
    startShare('s1', mode, KEY);
    lastDc!.onopen?.();
    deliver({ type: 'auth-response', response: 'expected-response' });
    await new Promise((r) => setTimeout(r, 0));
    sentMessages.length = 0;
    return lastDc!;
  }

  function dataPayloads(): string[] {
    return sentMessages
      .filter((s) => (s.msg as { type: string }).type === 'data')
      .map((s) => (s.msg as { payload: string }).payload);
  }

  it('enqueue: every carried size equals utf8ByteLength of its piece', async () => {
    const dc = await authed('readonly');
    // Park the drain (C3RP-03 backpressure) so the queue stays observable.
    dc.bufferedAmount = 2 * 1024 * 1024;
    const payload = mixedChunk(0, 100_000); // ~250 KB -> multiple pieces
    broadcastData('s1', payload);
    expect(dataPayloads()).toHaveLength(0);
    const snap = _pendingForTesting('s1')!;
    expect(snap.pieces.length).toBeGreaterThan(1);
    let sum = 0;
    for (const p of snap.pieces) {
      expect(p.bytes).toBe(encoder.encode(p.text).length);
      expect(p.bytes).toBeLessThanOrEqual(CHUNK_BUDGET);
      sum += p.bytes;
    }
    expect(snap.pendingBytes).toBe(sum);
    expect(snap.pieces.map((p) => p.text).join('')).toBe(payload);
  });

  it('readonly shed: the carried size pairs with the shifted piece', async () => {
    const dc = await authed('readonly');
    dc.bufferedAmount = 2 * 1024 * 1024; // drain parked; backlog grows past the cap
    const TOTAL = 60;
    for (let i = 0; i < TOTAL; i++) broadcastData('s1', mixedChunk(i, 40_000)); // ~100 KB each
    const snap = _pendingForTesting('s1')!;
    // Shedding holds the backlog at or below the cap ...
    expect(snap.pendingBytes).toBeLessThanOrEqual(MAX_PENDING);
    // ... and the accounting still matches exactly the pieces that remain.
    let sum = 0;
    for (const p of snap.pieces) {
      expect(p.bytes).toBe(encoder.encode(p.text).length);
      sum += p.bytes;
    }
    expect(snap.pendingBytes).toBe(sum);
    const retained = snap.pieces.map((p) => p.text).join('');
    expect(retained.endsWith(mixedChunk(TOTAL - 1, 40_000))).toBe(true); // newest kept
    expect(retained.startsWith('b0-')).toBe(false); // oldest shed
  });

  it('drain: coalesces by carried sizes with full payload integrity, then empties', async () => {
    const dc = await authed('readwrite');
    dc.bufferedAmount = 2 * 1024 * 1024;
    const payload = mixedChunk(3, 100_000);
    broadcastData('s1', payload);
    const before = _pendingForTesting('s1')!;
    for (const p of before.pieces) {
      expect(p.bytes).toBe(encoder.encode(p.text).length);
    }
    // Unblock: 'bufferedamountlow' resumes the drain (C3RP-03).
    dc.bufferedAmount = 0;
    dc.onbufferedamountlow?.();
    const payloads = dataPayloads();
    expect(payloads.join('')).toBe(payload);
    for (const p of payloads) {
      // Coalescing by carried sizes never exceeds the true UTF-8 budget.
      expect(encoder.encode(p).length).toBeLessThanOrEqual(CHUNK_BUDGET);
    }
    const after = _pendingForTesting('s1')!;
    expect(after.pieces).toHaveLength(0);
    expect(after.pendingBytes).toBe(0);
  });
});
