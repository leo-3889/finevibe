// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { initUpdateBanner } from './update-banner';

import { setLocale, _resetForTesting as resetI18n } from '../i18n';

type UpdateEvent = 'onAvailable' | 'onDownloadProgress' | 'onDownloaded' | 'onError';
const listeners: Partial<Record<UpdateEvent, (info: { version?: string; percent?: number }) => void>> = {};

function setUpdateApi(): void {
  (window as unknown as { finevibe: unknown }).finevibe = {
    update: {
      onAvailable: (cb: typeof listeners.onAvailable) => { listeners.onAvailable = cb; },
      onDownloadProgress: (cb: typeof listeners.onDownloadProgress) => { listeners.onDownloadProgress = cb; },
      onDownloaded: (cb: typeof listeners.onDownloaded) => { listeners.onDownloaded = cb; },
      onError: (cb: typeof listeners.onError) => { listeners.onError = cb; },
      install: vi.fn(() => Promise.resolve()),
    },
  };
}

function mainArea(): HTMLElement | null {
  return document.getElementById('main-area');
}
function banner(): HTMLElement | null {
  return document.getElementById('update-banner');
}
function isHidden(): boolean {
  return banner()?.classList.contains('hidden') ?? true;
}

beforeEach(() => {
  vi.useFakeTimers();
  document.body.innerHTML = '<div id="main-area"></div>';
  for (const k of Object.keys(listeners)) delete listeners[k as UpdateEvent];
  resetI18n();
  setUpdateApi();
});

afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = '';
});

describe('update-banner (J-matrix #12)', () => {
  it('attaches as the first child of #main-area, hidden', () => {
    initUpdateBanner();
    expect(mainArea()!.firstElementChild!.id).toBe('update-banner');
    expect(isHidden()).toBe(true);
  });

  it('no #main-area: init is a no-op', () => {
    document.body.innerHTML = '';
    initUpdateBanner();
    expect(banner()).toBeNull();
    expect(listeners.onAvailable).toBeUndefined();
  });

  it('available -> visible "Downloading update v1.2.3..." with no action button', () => {
    initUpdateBanner();
    listeners.onAvailable!({ version: '1.2.3' });
    expect(isHidden()).toBe(false);
    expect(banner()!.querySelector('.update-banner-message')!.textContent).toBe('Downloading update v1.2.3...');
    expect(banner()!.querySelector('.update-banner-btn')!.classList.contains('hidden')).toBe(true);
  });

  it('progress renders the known version, falls back to "update" without one', () => {
    initUpdateBanner();
    listeners.onDownloadProgress!({ percent: 42 });
    expect(banner()!.querySelector('.update-banner-message')!.textContent).toBe('Downloading update... 42%');
    listeners.onAvailable!({ version: '1.2.3' });
    listeners.onDownloadProgress!({ percent: 60 });
    expect(banner()!.querySelector('.update-banner-message')!.textContent).toBe('Downloading v1.2.3... 60%');
  });

  it('downloaded -> "ready." + Restart button wired to update.install', () => {
    initUpdateBanner();
    listeners.onAvailable!({ version: '1.2.3' });
    listeners.onDownloaded!({ version: '1.2.3' });
    expect(banner()!.querySelector('.update-banner-message')!.textContent).toBe('Update v1.2.3 ready.');
    const btn = banner()!.querySelector('.update-banner-btn')! as HTMLButtonElement;
    expect(btn.classList.contains('hidden')).toBe(false);
    expect(btn.textContent).toBe('Restart');
    btn.click();
    expect((window as unknown as { finevibe: { update: { install: ReturnType<typeof vi.fn> } } }).finevibe.update.install)
      .toHaveBeenCalledTimes(1);
  });

  it('an install that does not start says so and offers Restart again', async () => {
    initUpdateBanner();
    listeners.onDownloaded!({ version: '1.2.3' });
    const btn = banner()!.querySelector('.update-banner-btn')! as HTMLButtonElement;
    btn.click();
    listeners.onError!({});
    const text = (): string | null => banner()!.querySelector('.update-banner-message')!.textContent;
    expect(text()).toBe('The update could not be installed. The app keeps running.');
    expect(btn.classList.contains('hidden')).toBe(false);

    // The other way it fails: the request itself is refused.
    listeners.onDownloaded!({ version: '1.2.3' });
    const { install } = (window as unknown as { finevibe: { update: { install: ReturnType<typeof vi.fn> } } }).finevibe.update;
    install.mockRejectedValueOnce(new Error('boom'));
    btn.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(text()).toBe('The update could not be installed. The app keeps running.');
  });

  it('C4S-05: error during download replaces the stalled progress and auto-hides; idle error stays silent', () => {
    initUpdateBanner();
    // Idle error: nothing was in flight -> silent.
    listeners.onError!({});
    expect(isHidden()).toBe(true);
    // Now a download is in flight...
    listeners.onAvailable!({ version: '1.2.3' });
    listeners.onError!({});
    expect(banner()!.querySelector('.update-banner-message')!.textContent).toBe('Update download failed');
    // ...and auto-hides after 5 s.
    vi.advanceTimersByTime(5001);
    expect(isHidden()).toBe(true);
  });

  it('an older auto-hide timer never hides a newer message (OPEN-64)', () => {
    initUpdateBanner();
    listeners.onAvailable!({ version: '1.2.3' });
    listeners.onError!({});              // arms the 5 s auto-hide
    vi.advanceTimersByTime(4000);
    listeners.onAvailable!({ version: '1.2.4' }); // a new download starts
    vi.advanceTimersByTime(2000);        // the old timer's deadline passes
    expect(isHidden()).toBe(false);
  });

  const message = () => banner()!.querySelector('.update-banner-message')!.textContent;

  it('OPEN-218: progress after a failed download does not bring the bar back', () => {
    initUpdateBanner();
    listeners.onAvailable!({ version: '1.2.3' });
    listeners.onError!({});
    listeners.onDownloadProgress!({ percent: 43 });
    expect(message()).toBe('Update download failed');
    vi.advanceTimersByTime(5001);
    listeners.onDownloadProgress!({ percent: 44 });
    expect(isHidden()).toBe(true);
    // A new download reports progress again.
    listeners.onAvailable!({ version: '1.2.4' });
    listeners.onDownloadProgress!({ percent: 5 });
    expect(message()).toBe('Downloading v1.2.4... 5%');
  });

  it('a failure replaces progress even when `available` was missed (renderer reload)', () => {
    initUpdateBanner();
    listeners.onDownloadProgress!({ percent: 42 });
    listeners.onError!({});
    expect(message()).toBe('Update download failed');
  });

  it('OPEN-218: progress after the download finished keeps the Restart button', () => {
    initUpdateBanner();
    listeners.onAvailable!({ version: '1.2.3' });
    listeners.onDownloaded!({ version: '1.2.3' });
    listeners.onDownloadProgress!({ percent: 100 });
    expect(message()).toBe('Update v1.2.3 ready.');
    expect(banner()!.querySelector('.update-banner-btn')!.classList.contains('hidden')).toBe(false);
  });

  it('OPEN-217: every message is translated, and a locale switch re-translates the visible one', () => {
    initUpdateBanner();
    listeners.onAvailable!({ version: '1.2.3' });
    setLocale('zh-CN');
    expect(message()).toBe('正在下载更新 v1.2.3…');
    listeners.onDownloadProgress!({ percent: 60 });
    expect(message()).toBe('正在下载 v1.2.3… 60%');
    listeners.onDownloaded!({ version: '1.2.3' });
    expect(message()).toBe('更新 v1.2.3 已就绪。');
    expect(banner()!.querySelector('.update-banner-btn')!.textContent).toBe('重启');
    setLocale('en');
    expect(message()).toBe('Update v1.2.3 ready.');
    expect(banner()!.querySelector('.update-banner-btn')!.textContent).toBe('Restart');
  });
});
