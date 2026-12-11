// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { TopFile, TopFilesResult } from '../../../../shared/types.js';
import type { CliProviderMeta } from '../../../../shared/types.js';
import type { WidgetHost } from './widget-host.js';

vi.mock('../../../state.js', () => ({
  appState: {
    projects: [] as { id: string; path: string }[],
    addPlanSession: vi.fn(),
  },
}));
vi.mock('../../../open-file-reader.js', () => ({ openFileReaderChecked: vi.fn() }));
vi.mock('../../../session-cost.js', () => ({ formatTokens: (n: number) => `${n}tok` }));
vi.mock('../../terminal-pane.js', () => ({ setPendingPrompt: vi.fn() }));
vi.mock('../../board/board-context-menu.js', () => ({ showContextMenu: vi.fn() }));

let providerMetas: CliProviderMeta[] = [];
vi.mock('../../../provider-availability.js', () => ({
  getAvailableProviderMetas: () => providerMetas,
}));

import { appState } from '../../../state.js';
import { openFileReaderChecked } from '../../../open-file-reader.js';
import { setPendingPrompt } from '../../terminal-pane.js';
import { showContextMenu } from '../../board/board-context-menu.js';
import { createTopFilesWidget } from './top-files-widget.js';

const addPlanSession = vi.mocked(appState.addPlanSession);
const topFilesByTokens = vi.fn();

function stubIpc(): void {
  (window as unknown as { finevibe: unknown }).finevibe = { fs: { topFilesByTokens } };
}

/** Plan-capable provider meta; the widget only shows the split chevron past one. */
function meta(id: string, planModeArg = true): CliProviderMeta {
  return { id, displayName: id.toUpperCase(), capabilities: { planModeArg } } as unknown as CliProviderMeta;
}

function file(path: string, tokens: number): TopFile {
  return { path, tokens, size: tokens * 4 };
}

function makeHost(config: Record<string, unknown> = {}): WidgetHost {
  return {
    projectId: 'p1',
    getConfig: () => config,
  } as unknown as WidgetHost;
}

/** Rows belong to the most recently mounted widget, so re-mounts in one test do not cross-talk. */
let mounted: HTMLElement | null = null;

function mount(config: Record<string, unknown> = {}) {
  const widget = createTopFilesWidget(makeHost(config));
  document.body.appendChild(widget.element);
  mounted = widget.element;
  return widget;
}

function rows(): HTMLElement[] {
  return [...(mounted?.querySelectorAll<HTMLElement>('.widget-top-files-row') ?? [])];
}

/** Drain the widget's loadAndRender promise chain (no wall-clock timers). */
async function flush(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i++) await Promise.resolve();
}

function withProject(): void {
  appState.projects = [{ id: 'p1', path: '/repo/p1' }];
}

beforeEach(() => {
  document.body.innerHTML = '';
  vi.clearAllMocks();
  providerMetas = [];
  topFilesByTokens.mockReset();
  appState.projects = [];
  stubIpc();
});

describe('top-files-widget loading', () => {
  it('shows the scanning placeholder until the scan resolves', async () => {
    withProject();
    const pending = Promise.withResolvers<TopFilesResult>();
    topFilesByTokens.mockReturnValue(pending.promise);

    const widget = mount();
    expect(widget.element.querySelector('.widget-top-files-loading')?.textContent).toContain('Scanning');
    expect(rows()).toHaveLength(0);

    pending.resolve({ ok: true, files: [file('a.ts', 1200)], scanned: 1, skipped: 0 });
    await flush();
    expect(widget.element.querySelector('.widget-top-files-loading')).toBeNull();
    expect(rows()).toHaveLength(1);
  });

  it('scans the project path with the configured limit, defaulting to 10', async () => {
    withProject();
    topFilesByTokens.mockResolvedValue({ ok: true, files: [], scanned: 0, skipped: 0 });

    mount();
    await flush();
    expect(topFilesByTokens).toHaveBeenLastCalledWith('/repo/p1', 10);

    mount({ limit: 3 });
    await flush();
    expect(topFilesByTokens).toHaveBeenLastCalledWith('/repo/p1', 3);
  });

  it('reports a missing project without touching IPC', async () => {
    const widget = mount();
    await flush();
    expect(widget.element.querySelector('.widget-top-files-empty')?.textContent).toBe('Project not found.');
    expect(topFilesByTokens).not.toHaveBeenCalled();
  });
});

describe('top-files-widget scan outcomes', () => {
  it('renders one row per file with path, token label and a token-count tooltip', async () => {
    withProject();
    topFilesByTokens.mockResolvedValue({ ok: true, files: [file('src/big.ts', 1200), file('src/ok.ts', 40)], scanned: 2, skipped: 0 });

    const widget = mount();
    await flush();

    const [first, second] = rows();
    expect(first.querySelector('.widget-top-files-row-path')?.textContent).toBe('src/big.ts');
    expect(first.querySelector('.widget-top-files-row-tokens')?.textContent).toBe('~ 1200tok');
    expect(first.title).toBe('src/big.ts — 1,200 tokens');
    expect(second.querySelector('.widget-top-files-row-path')?.textContent).toBe('src/ok.ts');
    expect(widget.element.querySelector('.widget-top-files-empty')).toBeNull();
  });

  it('says no countable files when the scan returns none', async () => {
    withProject();
    topFilesByTokens.mockResolvedValue({ ok: true, files: [], scanned: 0, skipped: 0 });

    const widget = mount();
    await flush();
    expect(widget.element.querySelector('.widget-top-files-empty')?.textContent).toBe('No countable text files found.');
    expect(rows()).toHaveLength(0);
  });

  it('shows a failure message when the scan reports !ok or throws', async () => {
    withProject();
    topFilesByTokens.mockResolvedValue({ ok: false });
    const failed = mount();
    await flush();
    expect(failed.element.querySelector('.widget-top-files-empty')?.textContent).toBe('Could not scan project files.');

    topFilesByTokens.mockRejectedValue(new Error('ENOENT'));
    const threw = mount();
    await flush();
    expect(threw.element.querySelector('.widget-top-files-empty')?.textContent).toBe('Could not scan project files.');
  });
});

describe('top-files-widget row interaction', () => {
  beforeEach(async () => {
    withProject();
    topFilesByTokens.mockResolvedValue({ ok: true, files: [file('src/big.ts', 9000)], scanned: 1, skipped: 0 });
  });

  it('opens the file reader for the clicked row', async () => {
    mount();
    await flush();
    rows()[0].click();
    expect(openFileReaderChecked).toHaveBeenCalledWith('p1', 'src/big.ts');
  });

  it('split starts a plan session seeded with the split prompt', async () => {
    addPlanSession.mockReturnValue({ id: 's1' } as never);
    mount();
    await flush();

    rows()[0].querySelector<HTMLElement>('.widget-github-fix-main')!.click();
    expect(addPlanSession).toHaveBeenCalledWith('p1', 'Split: src/big.ts', true, undefined);
    expect(setPendingPrompt).toHaveBeenCalledWith('s1', expect.stringContaining('src/big.ts'));
  });

  it('split does nothing when no session could be created', async () => {
    addPlanSession.mockReturnValue(undefined);
    mount();
    await flush();

    rows()[0].querySelector<HTMLElement>('.widget-github-fix-main')!.click();
    expect(addPlanSession).toHaveBeenCalledOnce();
    expect(setPendingPrompt).not.toHaveBeenCalled();
  });

  it('hides the provider chevron unless more than one provider supports plan mode', async () => {
    providerMetas = [meta('claude')];
    mount();
    await flush();
    expect(rows()[0].querySelector('.widget-github-fix-dropdown')).toBeNull();

    providerMetas = [meta('claude'), meta('codex', false)];
    mount();
    await flush();
    // The chevron appears only for plan-capable providers, so one plan provider is still hidden.
    expect(rows()[0].querySelector('.widget-github-fix-dropdown')).toBeNull();

    providerMetas = [meta('claude'), meta('codex')];
    mount();
    await flush();
    expect(rows()[0].querySelector('.widget-github-fix-dropdown')).not.toBeNull();
  });

  it('chevron offers every plan-capable provider and routes its choice to that provider', async () => {
    providerMetas = [meta('claude'), meta('codex'), meta('gemini', false)];
    addPlanSession.mockReturnValue({ id: 's2' } as never);
    let items: { label: string; action: () => void }[] = [];
    vi.mocked(showContextMenu).mockImplementation((_x, _y, list) => {
      items = list as unknown as { label: string; action: () => void }[];
    });

    mount();
    await flush();
    rows()[0].querySelector<HTMLElement>('.widget-github-fix-dropdown')!.click();

    expect(items.map((i) => i.label)).toEqual(['CLAUDE', 'CODEX']);
    items[1].action();
    expect(addPlanSession).toHaveBeenCalledWith('p1', 'Split: src/big.ts', true, 'codex');
    expect(setPendingPrompt).toHaveBeenCalledWith('s2', expect.stringContaining('src/big.ts'));
  });

  it('a button click does not also open the file reader', async () => {
    mount();
    await flush();
    rows()[0].querySelector<HTMLElement>('.widget-github-fix-main')!.click();
    expect(openFileReaderChecked).not.toHaveBeenCalled();
  });
});

describe('top-files-widget lifecycle', () => {
  it('destroy() drops an in-flight scan instead of painting into the detached DOM', async () => {
    withProject();
    const pending = Promise.withResolvers<TopFilesResult>();
    topFilesByTokens.mockReturnValue(pending.promise);

    const widget = mount();
    widget.destroy();
    pending.resolve({ ok: true, files: [file('late.ts', 10)], scanned: 1, skipped: 0 });
    await flush();

    // The late result must not be rendered: still the loading placeholder, no rows.
    expect(widget.element.querySelector('.widget-top-files-loading')).not.toBeNull();
    expect(rows()).toHaveLength(0);
  });

  it('refresh() re-scans and replaces the previous list', async () => {
    withProject();
    topFilesByTokens
      .mockResolvedValueOnce({ ok: true, files: [file('first.ts', 10)], scanned: 1, skipped: 0 })
      .mockResolvedValueOnce({ ok: true, files: [file('second.ts', 20)], scanned: 1, skipped: 0 });

    const widget = mount();
    await flush();
    expect(rows()[0].querySelector('.widget-top-files-row-path')?.textContent).toBe('first.ts');

    widget.refresh!();
    await flush();
    expect(topFilesByTokens).toHaveBeenCalledTimes(2);
    expect(rows().map((r) => r.querySelector('.widget-top-files-row-path')?.textContent)).toEqual(['second.ts']);
  });
});