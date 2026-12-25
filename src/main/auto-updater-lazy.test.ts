import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const updater = vi.hoisted(() => ({ init: vi.fn(), dispose: vi.fn() }));
vi.mock('./auto-updater', () => ({ initAutoUpdater: updater.init }));

describe('auto-updater-lazy', () => {
  let lazy: typeof import('./auto-updater-lazy');

  beforeEach(async () => {
    vi.resetModules();
    vi.useFakeTimers();
    updater.init.mockReset().mockReturnValue(updater.dispose);
    updater.dispose.mockReset();
    lazy = await import('./auto-updater-lazy');
  });
  afterEach(() => vi.useRealTimers());

  it('initialises once, after the delay, whoever asks first', async () => {
    lazy.scheduleAutoUpdater();
    expect(updater.init).not.toHaveBeenCalled();
    await lazy.loadAutoUpdater(); // manual check before the timer
    await vi.advanceTimersByTimeAsync(10_000);
    expect(updater.init).toHaveBeenCalledTimes(1);
    lazy.disposeAutoUpdater();
    expect(updater.dispose).toHaveBeenCalledTimes(1);
  });

  it('a quit before the delay never initialises it', async () => {
    lazy.scheduleAutoUpdater();
    lazy.disposeAutoUpdater();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(updater.init).not.toHaveBeenCalled();
    await lazy.loadAutoUpdater();
    expect(updater.init).not.toHaveBeenCalled();
  });
});
