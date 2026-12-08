import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Mock helper modules so we don't exercise real crypto/webrtc utils
const sentMessages: Array<{ dc: unknown; msg: unknown }> = [];
vi.mock('./webrtc-utils.js', () => ({
  ICE_CONFIG: {},
  sendMessage: vi.fn((dc: unknown, msg: unknown) => {
    sentMessages.push({ dc, msg });
  }),
  waitForIceGathering: vi.fn(async () => {}),
  encodeConnectionCode: vi.fn(async () => 'encoded-answer'),
  decodeConnectionCode: vi.fn(async () => ({ type: 'offer', sdp: 'v=0' })),
}));

vi.mock('./share-crypto.js', () => ({
  validateShareKey: (key: string) => /^[0-9a-f]{32}$/i.test(key) ? null : 'Invalid share key',
  hexToBytes: vi.fn((hex: string) => new Uint8Array([hex.length])),
  computeChallengeResponse: vi.fn(async () => 'response-hex'),
}));

import { joinShare, _resetForTesting, parseHostMessage, MAX_REMOTE_COLS, MAX_REMOTE_ROWS, MAX_REMOTE_SESSION_NAME } from './peer-guest.js';

it('rejects short sharing keys', () => {
  expect(() => joinShare('offer-code', '1234')).toThrow(/share key/i);
});

// ---- RTCPeerConnection / RTCDataChannel stubs ----
interface FakeDataChannel {
  readyState: 'open' | 'closed';
  send: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  onopen: (() => void) | null;
  onmessage: ((ev: { data: string }) => void) | null;
  onclose: (() => void) | null;
}

interface FakePeerConnection {
  ondatachannel: ((ev: { channel: FakeDataChannel }) => void) | null;
  oniceconnectionstatechange: (() => void) | null;
  iceConnectionState: RTCIceConnectionState;
  setRemoteDescription: ReturnType<typeof vi.fn>;
  setLocalDescription: ReturnType<typeof vi.fn>;
  createAnswer: ReturnType<typeof vi.fn>;
  localDescription: RTCSessionDescription | null;
  close: ReturnType<typeof vi.fn>;
}

let lastPc: FakePeerConnection | null = null;

function makeDC(): FakeDataChannel {
  return {
    readyState: 'open',
    send: vi.fn(),
    close: vi.fn(),
    onopen: null,
    onmessage: null,
    onclose: null,
  };
}

beforeEach(() => {
  sentMessages.length = 0;
  _resetForTesting();

  class FakeRTCPeerConnection {
    ondatachannel: FakePeerConnection['ondatachannel'] = null;
    oniceconnectionstatechange: FakePeerConnection['oniceconnectionstatechange'] = null;
    iceConnectionState: RTCIceConnectionState = 'new';
    setRemoteDescription = vi.fn(async () => {});
    setLocalDescription = vi.fn(async () => {});
    createAnswer = vi.fn(async () => ({ type: 'answer', sdp: 'v=0' }));
    localDescription = { type: 'answer', sdp: 'v=0' } as unknown as RTCSessionDescription;
    close = vi.fn();
    constructor() {
      lastPc = this as unknown as FakePeerConnection;
    }
  }

  (globalThis as unknown as { RTCPeerConnection: unknown }).RTCPeerConnection = FakeRTCPeerConnection;
  (globalThis as unknown as { RTCSessionDescription: unknown }).RTCSessionDescription = class {
    constructor(public init: RTCSessionDescriptionInit) {}
  };
});

afterEach(() => {
  lastPc = null;
});

function deliver(dc: FakeDataChannel, msg: unknown): void {
  dc.onmessage?.({ data: JSON.stringify(msg) });
}

function attachChannel(): FakeDataChannel {
  const dc = makeDC();
  lastPc!.ondatachannel?.({ channel: dc });
  dc.onopen?.();
  return dc;
}

describe('joinShare', () => {
  it('returns a unique guestId and a handle', () => {
    const a = joinShare('offer-code', '0123456789abcdef0123456789abcdef');
    const b = joinShare('offer-code', '0123456789abcdef0123456789abcdef');
    expect(a.guestId).not.toBe(b.guestId);
    expect(typeof a.handle.getAnswer).toBe('function');
  });

  it('getAnswer decodes the offer and produces an encoded answer', async () => {
    const { handle } = joinShare('offer-code', '0123456789abcdef0123456789abcdef');
    const answer = await handle.getAnswer();
    expect(answer).toBe('encoded-answer');
    expect(lastPc!.setRemoteDescription).toHaveBeenCalled();
    expect(lastPc!.createAnswer).toHaveBeenCalled();
    expect(lastPc!.setLocalDescription).toHaveBeenCalled();
  });

  it('responds to an auth-challenge with an auth-response', async () => {
    const { handle } = joinShare('offer-code', '0123456789abcdef0123456789abcdef');
    void handle.getAnswer();
    const dc = attachChannel();
    deliver(dc, { type: 'auth-challenge', challenge: 'deadbeef' });
    // sendMessage is async because computeChallengeResponse is mocked as async
    await new Promise((r) => setTimeout(r, 0));
    const sent = sentMessages.find((s) => (s.msg as { type: string }).type === 'auth-response');
    expect(sent).toBeDefined();
    expect((sent!.msg as { response: string }).response).toBe('response-hex');
  });

  it('fires onAuthFailed and disconnects when auth-result.ok is false', () => {
    const { handle } = joinShare('offer-code', '0123456789abcdef0123456789abcdef');
    const authFailed = vi.fn();
    handle.onAuthFailed(authFailed);
    const dc = attachChannel();
    deliver(dc, { type: 'auth-result', ok: false, reason: 'bad PIN' });
    expect(authFailed).toHaveBeenCalledWith('bad PIN');
    expect(dc.close).toHaveBeenCalled();
    expect(lastPc!.close).toHaveBeenCalled();
  });

  // P2-64: the host has a 10 s auth timeout; without a guest twin an
  // abandoned join (channel opens, host never answers the handshake, ICE
  // never fires disconnected) kept a live RTCPeerConnection and a
  // pendingJoinHandles entry until app quit.
  it('reclaims an abandoned join when no auth-result arrives within the host-parity timeout', () => {
    vi.useFakeTimers();
    try {
      const { handle } = joinShare('offer-code', '0123456789abcdef0123456789abcdef');
      const authFailed = vi.fn();
      const onDisc = vi.fn();
      handle.onAuthFailed(authFailed);
      handle.onDisconnected(onDisc);
      const dc = attachChannel(); // channel open, host silent from here on
      vi.advanceTimersByTime(10_000);
      expect(authFailed).toHaveBeenCalledWith('Authentication timed out');
      expect(dc.close).toHaveBeenCalledTimes(1);
      // The PC must CLOSE, not just be dropped from the map: an open PC
      // keeps emitting ICE connectivity checks toward the departed host.
      expect(lastPc!.close).toHaveBeenCalledTimes(1);
      expect(onDisc).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a successful auth-result disarms the auth timeout', () => {
    vi.useFakeTimers();
    try {
      const { handle } = joinShare('offer-code', '0123456789abcdef0123456789abcdef');
      const onDisc = vi.fn();
      handle.onDisconnected(onDisc);
      const dc = attachChannel();
      deliver(dc, { type: 'auth-result', ok: true });
      vi.advanceTimersByTime(60_000);
      expect(onDisc).not.toHaveBeenCalled();
      expect(lastPc!.close).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('ignores non-auth messages before authentication completes', () => {
    const { handle } = joinShare('offer-code', '0123456789abcdef0123456789abcdef');
    const onData = vi.fn();
    handle.onData(onData);
    const dc = attachChannel();
    deliver(dc, { type: 'data', payload: 'should-be-ignored' });
    expect(onData).not.toHaveBeenCalled();
  });

  it('routes init/data/resize/end messages after successful auth', () => {
    const { handle } = joinShare('offer-code', '0123456789abcdef0123456789abcdef');
    const onInit = vi.fn();
    const onData = vi.fn();
    const onResize = vi.fn();
    const onEnd = vi.fn();
    handle.onInit(onInit);
    handle.onData(onData);
    handle.onResize(onResize);
    handle.onEnd(onEnd);
    const dc = attachChannel();
    deliver(dc, { type: 'auth-result', ok: true });
    deliver(dc, {
      type: 'init',
      scrollback: 'hello',
      mode: 'readwrite',
      cols: 80,
      rows: 24,
      sessionName: 'test',
    });
    expect(onInit).toHaveBeenCalledWith({
      scrollback: 'hello',
      mode: 'readwrite',
      cols: 80,
      rows: 24,
      sessionName: 'test',
    });
    deliver(dc, { type: 'data', payload: 'chunk' });
    expect(onData).toHaveBeenCalledWith('chunk');
    deliver(dc, { type: 'resize', cols: 100, rows: 30 });
    expect(onResize).toHaveBeenCalledWith(100, 30);
    deliver(dc, { type: 'end' });
    expect(onEnd).toHaveBeenCalled();
  });

  it('replies to ping with a pong after auth', () => {
    const { handle } = joinShare('offer-code', '0123456789abcdef0123456789abcdef');
    void handle;
    const dc = attachChannel();
    deliver(dc, { type: 'auth-result', ok: true });
    sentMessages.length = 0;
    deliver(dc, { type: 'ping' });
    expect(sentMessages.some((s) => (s.msg as { type: string }).type === 'pong')).toBe(true);
  });

  it('ignores malformed JSON without throwing', () => {
    joinShare('offer-code', '0123456789abcdef0123456789abcdef');
    const dc = attachChannel();
    expect(() => dc.onmessage?.({ data: 'not-json' })).not.toThrow();
  });

  describe('sendInput', () => {
    it('is a no-op in readonly mode', () => {
      const { handle } = joinShare('offer-code', '0123456789abcdef0123456789abcdef');
      const dc = attachChannel();
      deliver(dc, { type: 'auth-result', ok: true });
      deliver(dc, {
        type: 'init',
        scrollback: '',
        mode: 'readonly',
        cols: 80,
        rows: 24,
        sessionName: 'test',
      });
      sentMessages.length = 0;
      handle.sendInput('a');
      expect(sentMessages).toHaveLength(0);
    });

    it('sends an input message in readwrite mode', () => {
      const { handle } = joinShare('offer-code', '0123456789abcdef0123456789abcdef');
      const dc = attachChannel();
      deliver(dc, { type: 'auth-result', ok: true });
      deliver(dc, {
        type: 'init',
        scrollback: '',
        mode: 'readwrite',
        cols: 80,
        rows: 24,
        sessionName: 'test',
      });
      sentMessages.length = 0;
      handle.sendInput('hi');
      expect(sentMessages).toContainEqual(
        expect.objectContaining({ msg: { type: 'input', payload: 'hi' } }),
      );
    });

    it('is a no-op before connection is open', () => {
      const { handle } = joinShare('offer-code', '0123456789abcdef0123456789abcdef');
      handle.sendInput('x');
      expect(sentMessages).toHaveLength(0);
    });
  });

  describe('disconnect', () => {
    it('fires onDisconnected exactly once even when called multiple times', () => {
      const { handle } = joinShare('offer-code', '0123456789abcdef0123456789abcdef');
      const onDisc = vi.fn();
      handle.onDisconnected(onDisc);
      const dc = attachChannel();
      dc.onclose?.();
      dc.onclose?.();
      expect(onDisc).toHaveBeenCalledTimes(1);
    });

    it('also fires on ICE disconnected state', () => {
      const { handle } = joinShare('offer-code', '0123456789abcdef0123456789abcdef');
      const onDisc = vi.fn();
      handle.onDisconnected(onDisc);
      attachChannel();
      (lastPc as unknown as { iceConnectionState: RTCIceConnectionState }).iceConnectionState = 'failed';
      lastPc!.oniceconnectionstatechange?.();
      expect(onDisc).toHaveBeenCalledTimes(1);
    });

    it('ICE failed closes both the peer connection and the data channel', () => {
      // Regression: peer-loss teardown used to only delete the map entry,
      // leaving the RTCPeerConnection sending ICE checks to the departed host.
      joinShare('offer-code', '0123456789abcdef0123456789abcdef');
      const dc = attachChannel();
      (lastPc as unknown as { iceConnectionState: RTCIceConnectionState }).iceConnectionState = 'failed';
      lastPc!.oniceconnectionstatechange?.();
      expect(dc.close).toHaveBeenCalledTimes(1);
      expect(lastPc!.close).toHaveBeenCalledTimes(1);
    });

    it('ICE disconnected tears down only after the C5R-02 grace expires', () => {
      vi.useFakeTimers();
      try {
        joinShare('offer-code', '0123456789abcdef0123456789abcdef');
        const dc = attachChannel();
        deliver(dc, { type: 'auth-result', ok: true });
        (lastPc as unknown as { iceConnectionState: RTCIceConnectionState }).iceConnectionState = 'disconnected';
        lastPc!.oniceconnectionstatechange?.();
        // Chromium self-recovers from transient ICE disconnects — no teardown yet.
        expect(dc.close).not.toHaveBeenCalled();
        expect(lastPc!.close).not.toHaveBeenCalled();
        vi.advanceTimersByTime(15_000);
        expect(dc.close).toHaveBeenCalledTimes(1);
        expect(lastPc!.close).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('ICE recovery within the grace window keeps the join alive (C5R-02)', () => {
      vi.useFakeTimers();
      try {
        joinShare('offer-code', '0123456789abcdef0123456789abcdef');
        const dc = attachChannel();
        deliver(dc, { type: 'auth-result', ok: true });
        (lastPc as unknown as { iceConnectionState: RTCIceConnectionState }).iceConnectionState = 'disconnected';
        lastPc!.oniceconnectionstatechange?.();
        (lastPc as unknown as { iceConnectionState: RTCIceConnectionState }).iceConnectionState = 'completed';
        lastPc!.oniceconnectionstatechange?.();
        vi.advanceTimersByTime(60_000);
        expect(dc.close).not.toHaveBeenCalled();
        expect(lastPc!.close).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it('host-side data-channel close closes the peer connection', () => {
      // dc.onclose is the other peer-loss path: closing only the channel
      // leaks the PC, which keeps gathering/connecting with no channel left.
      joinShare('offer-code', '0123456789abcdef0123456789abcdef');
      const dc = attachChannel();
      dc.onclose?.();
      expect(lastPc!.close).toHaveBeenCalledTimes(1);
    });

    it('manual disconnect() closes the connection', () => {
      const { handle } = joinShare('offer-code', '0123456789abcdef0123456789abcdef');
      attachChannel();
      handle.disconnect();
      expect(lastPc!.close).toHaveBeenCalled();
    });
  });

  describe('_resetForTesting', () => {
    it('disconnects all active guests and resets the id counter', () => {
      joinShare('offer-code', '0123456789abcdef0123456789abcdef');
      attachChannel();
      const pcRef = lastPc!;
      _resetForTesting();
      expect(pcRef.close).toHaveBeenCalled();
      // counter should restart
      const fresh = joinShare('offer-code', '0123456789abcdef0123456789abcdef');
      expect(fresh.guestId).toBe('guest-1');
    });
  });
});

describe('parseHostMessage - host frames are untrusted (OPEN-57)', () => {
  const init = { type: 'init', scrollback: '', mode: 'readonly', cols: 80, rows: 24, sessionName: 'S' };

  it('passes well-formed frames through', () => {
    expect(parseHostMessage(init)).toEqual(init);
    expect(parseHostMessage({ type: 'resize', cols: 120, rows: 40 })).toEqual({ type: 'resize', cols: 120, rows: 40 });
    expect(parseHostMessage({ type: 'data', payload: 'x' })).toEqual({ type: 'data', payload: 'x' });
    expect(parseHostMessage({ type: 'auth-challenge', challenge: 'a1B2' })).toEqual({ type: 'auth-challenge', challenge: 'a1B2' });
    expect(parseHostMessage({ type: 'auth-result', ok: true })).toEqual({ type: 'auth-result', ok: true, reason: undefined });
    expect(parseHostMessage({ type: 'end' })).toEqual({ type: 'end' });
  });

  it.each([
    ['cols as string', { ...init, cols: '80' }],
    ['zero rows', { ...init, rows: 0 }],
    ['huge cols', { ...init, cols: MAX_REMOTE_COLS + 1 }],
    ['fractional rows', { ...init, rows: 2.5 }],
    ['unknown mode', { ...init, mode: 'admin' }],
    ['non-string scrollback', { ...init, scrollback: 42 }],
  ])('drops an init with %s', (_label, frame) => {
    expect(parseHostMessage(frame)).toBeNull();
  });

  it('drops bad resize, data, challenge and result frames', () => {
    expect(parseHostMessage({ type: 'resize', cols: 80, rows: MAX_REMOTE_ROWS + 1 })).toBeNull();
    expect(parseHostMessage({ type: 'resize', cols: NaN, rows: 24 })).toBeNull();
    expect(parseHostMessage({ type: 'data', payload: { evil: true } })).toBeNull();
    expect(parseHostMessage({ type: 'auth-challenge' })).toBeNull();
    expect(parseHostMessage({ type: 'auth-challenge', challenge: 'abc' })).toBeNull();
    expect(parseHostMessage({ type: 'auth-challenge', challenge: 'zz' })).toBeNull();
    expect(parseHostMessage({ type: 'auth-result', ok: 'yes' })).toBeNull();
    expect(parseHostMessage({ type: 'nope' })).toBeNull();
    expect(parseHostMessage(null)).toBeNull();
    expect(parseHostMessage([1, 2])).toBeNull();
  });

  it('caps the host-chosen session name', () => {
    const out = parseHostMessage({ ...init, sessionName: 'n'.repeat(MAX_REMOTE_SESSION_NAME + 50) });
    expect(out && out.type === 'init' && out.sessionName.length).toBe(MAX_REMOTE_SESSION_NAME);
  });
});
