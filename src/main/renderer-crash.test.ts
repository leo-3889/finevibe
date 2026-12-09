import { describe, it, expect, vi } from 'vitest';
import {
  createReloadBudget,
  createRendererCrashHandler,
  RENDERER_RELOAD_LIMIT,
  RENDERER_RELOAD_WINDOW_MS,
  type RendererCrashDeps,
} from './renderer-crash';

function setup(askAnswer = true) {
  let t = 1_000_000;
  const clock = { now: () => t, advance: (ms: number) => { t += ms; } };
  const deps: RendererCrashDeps = {
    log: vi.fn(),
    killAllPtys: vi.fn(),
    reload: vi.fn(),
    quit: vi.fn(),
    notify: vi.fn(),
    askReload: vi.fn().mockResolvedValue(askAnswer),
    isWindowAlive: vi.fn().mockReturnValue(true),
  };
  const handle = createRendererCrashHandler(deps, createReloadBudget(clock.now));
  return { deps, handle, clock };
}

const crash = { reason: 'crashed', exitCode: 3 };

describe('renderer crash handling (OPEN-40)', () => {
  it('ignores a clean exit', async () => {
    const { deps, handle } = setup();
    await handle({ reason: 'clean-exit', exitCode: 0 });
    expect(deps.log).not.toHaveBeenCalled();
    expect(deps.reload).not.toHaveBeenCalled();
    expect(deps.killAllPtys).not.toHaveBeenCalled();
  });

  it('logs reason and exit code, stops every PTY, reloads and tells the user', async () => {
    const { deps, handle } = setup();
    await handle({ reason: 'oom', exitCode: -36861 });
    expect(deps.log).toHaveBeenCalledWith('[renderer] render-process-gone reason=oom exitCode=-36861');
    expect(deps.killAllPtys).toHaveBeenCalledTimes(1);
    expect(deps.reload).toHaveBeenCalledTimes(1);
    expect(deps.notify).toHaveBeenCalledWith(expect.stringContaining('(oom)'));
    // PTYs go before the reload, so the reloaded tabs never meet an old CLI.
    expect(vi.mocked(deps.killAllPtys).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(deps.reload).mock.invocationCallOrder[0]);
  });

  it(`reloads at most ${RENDERER_RELOAD_LIMIT} times in the window, then asks`, async () => {
    const { deps, handle } = setup(false);
    for (let i = 0; i < RENDERER_RELOAD_LIMIT; i++) await handle(crash);
    expect(deps.reload).toHaveBeenCalledTimes(RENDERER_RELOAD_LIMIT);
    expect(deps.askReload).not.toHaveBeenCalled();
    await handle(crash);
    expect(deps.reload).toHaveBeenCalledTimes(RENDERER_RELOAD_LIMIT);
    expect(deps.askReload).toHaveBeenCalledTimes(1);
    expect(deps.quit).toHaveBeenCalledTimes(1);
  });

  it('"Reload" after the cap reloads and starts a fresh budget', async () => {
    const { deps, handle } = setup(true);
    for (let i = 0; i <= RENDERER_RELOAD_LIMIT; i++) await handle(crash);
    expect(deps.reload).toHaveBeenCalledTimes(RENDERER_RELOAD_LIMIT + 1);
    expect(deps.quit).not.toHaveBeenCalled();
    // One reload of the fresh budget is spent; the rest reload without asking.
    for (let i = 0; i < RENDERER_RELOAD_LIMIT - 1; i++) await handle(crash);
    expect(deps.askReload).toHaveBeenCalledTimes(1);
  });

  it('the budget frees up once the window passes', async () => {
    const { deps, handle, clock } = setup(false);
    for (let i = 0; i < RENDERER_RELOAD_LIMIT; i++) await handle(crash);
    clock.advance(RENDERER_RELOAD_WINDOW_MS);
    await handle(crash);
    expect(deps.reload).toHaveBeenCalledTimes(RENDERER_RELOAD_LIMIT + 1);
    expect(deps.askReload).not.toHaveBeenCalled();
  });

  it('does nothing but log when the window is already gone', async () => {
    const { deps, handle } = setup();
    vi.mocked(deps.isWindowAlive).mockReturnValue(false);
    await handle(crash);
    expect(deps.log).toHaveBeenCalledTimes(1);
    expect(deps.killAllPtys).not.toHaveBeenCalled();
    expect(deps.reload).not.toHaveBeenCalled();
  });
});
