// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';

const addFileReaderSession = vi.fn();
const addBrowserTabSession = vi.fn();
const openExternal = vi.fn();
const exists = vi.fn();
const isDirectory = vi.fn();
// The module installs ONE process-wide fs-change listener
// (`ensureFileChangedListener` returns early once installed), so the handler
// is captured from the shared mock and fired at whichever pane a test owns.
const fsChangeHandlers: Array<(changes: { path: string }[]) => void> = [];
const onFsChange = vi.fn((handler: (changes: { path: string }[]) => void) => {
  fsChangeHandlers.push(handler);
  return () => {};
});
let activeProject: { id: string; path: string } | null = { id: 'p1', path: '/repo' };

vi.mock('../state.js', () => ({
  appState: {
    get activeProject() { return activeProject; },
    addFileReaderSession,
    addBrowserTabSession,
  },
}));
vi.mock('../session-close.js', () => ({ closeSessionIfFileMissing: vi.fn() }));
vi.mock('./search-bar.js', () => ({ destroySearchBar: vi.fn() }));

const { renderMarkdownContent, createFileReaderPane, showFileReaderPane, getFileReaderInstance, setFileReaderLine, destroyFileReaderPane } = await import('./file-reader.js');

beforeEach(() => {
  vi.clearAllMocks();
  exists.mockResolvedValue(true);
  isDirectory.mockResolvedValue(false);
  openExternal.mockResolvedValue(undefined);
  activeProject = { id: 'p1', path: '/repo' };
  document.body.innerHTML = '';
  // jsdom does not implement scrollIntoView.
  Element.prototype.scrollIntoView = vi.fn();
  (globalThis as unknown as { window: { finevibe: unknown } }).window.finevibe = {
    app: { openExternal },
    fs: { exists, isDirectory, onFsChange, watchDir: vi.fn(), unwatchDir: vi.fn() },
  };
});

/**
 * Render markdown, attach to the document, wait for the lazily loaded
 * marked+DOMPurify chunk to fill the wrapper (P3: those libs are no longer in
 * the boot entry), then click the first link.
 */
async function clickFirstLink(markdown: string, baseDir?: string): Promise<{ wrapper: HTMLElement; defaultPrevented: boolean }> {
  const wrapper = renderMarkdownContent(markdown, baseDir);
  document.body.appendChild(wrapper);
  await vi.waitFor(() => expect(wrapper.querySelector('a')).not.toBeNull());
  const anchor = wrapper.querySelector('a')!;
  const event = new MouseEvent('click', { bubbles: true, cancelable: true });
  anchor.dispatchEvent(event);
  return { wrapper, defaultPrevented: event.defaultPrevented };
}

describe('renderMarkdownContent link handling', () => {
  it('never lets a link navigate the app document', async () => {
    for (const md of [
      '[x](other.md)',
      '[x](https://example.com)',
      '[x](file:///etc/hosts)',
      '[x](#heading)',
      '[x](/abs/doc.md)',
    ]) {
      expect((await clickFirstLink(md, '/repo/docs')).defaultPrevented).toBe(true);
    }
  });

  it('opens a relative file link in a file reader tab, resolved against the base dir', async () => {
    await clickFirstLink('[x](../README.md)', '/repo/docs');
    await vi.waitFor(() => expect(addFileReaderSession).toHaveBeenCalledWith('p1', '/repo/README.md', undefined));
  });

  it('does not open a tab when the linked file is missing', async () => {
    exists.mockResolvedValue(false);
    await clickFirstLink('[x](gone.md)', '/repo/docs');
    await vi.waitFor(() => expect(exists).toHaveBeenCalled());
    expect(addFileReaderSession).not.toHaveBeenCalled();
  });

  it('does not open a tab for a directory link', async () => {
    isDirectory.mockResolvedValue(true);
    await clickFirstLink('[x](../guides)', '/repo/docs');
    await vi.waitFor(() => expect(isDirectory).toHaveBeenCalledWith('/repo/guides'));
    expect(addFileReaderSession).not.toHaveBeenCalled();
  });

  it('drops the tab when the project goes away mid-lookup', async () => {
    exists.mockImplementation(async () => {
      activeProject = null;
      return true;
    });
    await clickFirstLink('[x](../README.md)', '/repo/docs');
    await vi.waitFor(() => expect(exists).toHaveBeenCalled());
    expect(addFileReaderSession).not.toHaveBeenCalled();
  });

  it('ignores relative links when no base dir is known', async () => {
    await clickFirstLink('[x](sibling.md)');
    await Promise.resolve();
    expect(exists).not.toHaveBeenCalled();
    expect(addFileReaderSession).not.toHaveBeenCalled();
  });

  it('sends http(s) links to the system browser', async () => {
    await clickFirstLink('[x](https://example.com/a)', '/repo/docs');
    expect(openExternal).toHaveBeenCalledWith('https://example.com/a');
    expect(addFileReaderSession).not.toHaveBeenCalled();
  });

  it('scrolls to the matching heading for in-document anchors', async () => {
    const { wrapper } = await clickFirstLink('## Notification Types\n\n[x](#notification-types)', '/repo/docs');
    const heading = wrapper.querySelector('h2')!;
    expect(heading.scrollIntoView).toHaveBeenCalled();
  });

  it('ignores clicks that are not on a link', async () => {
    const wrapper = renderMarkdownContent('plain paragraph', '/repo/docs');
    document.body.appendChild(wrapper);
    await vi.waitFor(() => expect(wrapper.querySelector('p')).not.toBeNull());
    const event = new MouseEvent('click', { bubbles: true, cancelable: true });
    wrapper.querySelector('p')!.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
    expect(addFileReaderSession).not.toHaveBeenCalled();
  });
});


it('keeps a large file DOM bounded while navigating to a distant line', async () => {
  const content = Array.from({ length: 200000 }, (_, i) => `line ${i + 1}`).join('\n');
  Object.assign(window.finevibe.fs, {
    readFile: vi.fn(async () => ({ok: true, content})),
    watchDir: vi.fn(), unwatchDir: vi.fn(),
  });
  createFileReaderPane('large-preview', '/repo/large.txt');
  const instance = getFileReaderInstance('large-preview')!;
  document.body.appendChild(instance.element);
  try {
    showFileReaderPane('large-preview', false);
    await vi.waitFor(() => expect(instance.loaded).toBe(true));
    expect(instance.element.querySelectorAll('.file-reader-line')).toHaveLength(2000);
    expect(instance.element.querySelector('.file-reader-preview-notice')?.textContent).toContain('Search covers this preview only');
    setFileReaderLine('large-preview', 150000);
    expect(instance.element.querySelector('.file-reader-line-highlight')?.textContent).toBe('150000line 150000');
    expect(instance.element.querySelectorAll('.file-reader-line')).toHaveLength(2000);
    const next = [...instance.element.querySelectorAll('button')].find(button => button.textContent === 'Next')!;
    next.click();
    expect(instance.element.querySelector('.file-reader-line-num')?.textContent).toBe('152000');
    expect(instance.element.querySelectorAll('.file-reader-line')).toHaveLength(2000);
  } finally { destroyFileReaderPane('large-preview'); }
});

it('re-reads on a file change after the first read threw', async () => {
  // P2-118: the catch used to leave `loaded` false, and the fs watcher only
  // reloads a pane whose `loaded` is true — so a file whose read failed once
  // (EMFILE, a transient IPC rejection) never recovered: the pane sat on
  // "Failed to load file" for the rest of the session, whatever the file did.
  const readFile = vi.fn()
    .mockRejectedValueOnce(new Error('EMFILE: too many open files'))
    .mockResolvedValue({ ok: true, content: 'recovered after the change' });
  Object.assign(window.finevibe.fs, { readFile });
  createFileReaderPane('flaky-read', '/repo/flaky.txt');
  const instance = getFileReaderInstance('flaky-read')!;
  document.body.appendChild(instance.element);
  const fireFsChange = fsChangeHandlers[fsChangeHandlers.length - 1]!;
  try {
    showFileReaderPane('flaky-read', false);
    // A thrown read must land in the same terminal state as the sibling
    // failures (missing file, binary file): unsupported AND loaded.
    await vi.waitFor(() => expect(instance.loaded).toBe(true));
    expect(instance.unsupported).toBe(true);
    expect(instance.element.textContent).toContain('Failed to load file');
    expect(readFile).toHaveBeenCalledTimes(1);
    fireFsChange([{ path: '/repo/flaky.txt' }]);
    await vi.waitFor(() => expect(instance.element.textContent).toContain('recovered after the change'));
    expect(readFile).toHaveBeenCalledTimes(2);
  } finally { destroyFileReaderPane('flaky-read'); }
});

it('reloads per fs change per pane — there is no coalescer (P3-11)', async () => {
  // Pins the behavior the surviving code implements: ensureFileChangedListener
  // reloads each matching pane on each change it processes. The former
  // pendingReloads/reloadTimer block promising "one reload per session after
  // the main-process 150 ms coalescing window" was dead code and is gone;
  // nothing batches, and this test fails the day prose and code diverge.
  const readFile = vi.fn().mockResolvedValue({ ok: true, content: 'v1' });
  Object.assign(window.finevibe.fs, { readFile });
  createFileReaderPane('burst', '/repo/burst.txt');
  const instance = getFileReaderInstance('burst')!;
  document.body.appendChild(instance.element);
  const fireFsChange = fsChangeHandlers[fsChangeHandlers.length - 1]!;
  try {
    showFileReaderPane('burst', false);
    await vi.waitFor(() => expect(instance.loaded).toBe(true));
    expect(readFile).toHaveBeenCalledTimes(1);

    readFile.mockResolvedValue({ ok: true, content: 'v2' });
    fireFsChange([{ path: '/repo/burst.txt' }]);
    await vi.waitFor(() => expect(readFile).toHaveBeenCalledTimes(2));
    fireFsChange([{ path: '/repo/burst.txt' }]);
    await vi.waitFor(() => expect(readFile).toHaveBeenCalledTimes(3));
  } finally {
    destroyFileReaderPane('burst');
  }
});

describe('CRLF rendering (raw file reader)', () => {
  // white-space:pre + LF-only splitting rendered every line of a CRLF file
  // double-height: the trailing '\r' after the split leaves a visibly empty
  // line per source line. The pane normalizes CRLF/CR to LF before splitting.
  // NonNullable: getFileReaderInstance returns T | undefined, and every caller
  // here has just created the pane, so the undefined arm is unreachable. Without
  // it each call site trips "instance is possibly undefined" - and the project's
  // typecheck excludes renderer tests (OPEN-36), so nothing else would catch it.
  async function renderRaw(sessionId: string, content: string): Promise<NonNullable<ReturnType<typeof getFileReaderInstance>>> {
    Object.assign(window.finevibe.fs, { readFile: vi.fn(async () => ({ ok: true, content })) });
    createFileReaderPane(sessionId, `/repo/${sessionId}.txt`);
    const instance = getFileReaderInstance(sessionId)!;
    document.body.appendChild(instance.element);
    showFileReaderPane(sessionId, false);
    await vi.waitFor(() => expect(instance.loaded).toBe(true));
    return instance;
  }

  it('renders a CRLF file as one row per source line', async () => {
    const instance = await renderRaw('crlf', 'a\r\nb');
    try {
      const rows = instance.element.querySelectorAll('.file-reader-line');
      expect(rows).toHaveLength(2);
      expect(rows[0].querySelector('.file-reader-line-text')?.textContent).toBe('a');
      expect(rows[1].querySelector('.file-reader-line-text')?.textContent).toBe('b');
      expect(instance.element.textContent).not.toMatch(/\r/);
    } finally {
      destroyFileReaderPane('crlf');
    }
  });

  it('renders a CR-only file as one row per source line', async () => {
    const instance = await renderRaw('cr', 'a\rb');
    try {
      const rows = instance.element.querySelectorAll('.file-reader-line');
      expect(rows).toHaveLength(2);
      expect(rows[0].querySelector('.file-reader-line-text')?.textContent).toBe('a');
      expect(rows[1].querySelector('.file-reader-line-text')?.textContent).toBe('b');
    } finally {
      destroyFileReaderPane('cr');
    }
  });

  it('leaves a pure-LF file unchanged', async () => {
    const instance = await renderRaw('lf', 'a\nb\nc');
    try {
      const rows = instance.element.querySelectorAll('.file-reader-line');
      expect(rows).toHaveLength(3);
      expect(rows[2].querySelector('.file-reader-line-text')?.textContent).toBe('c');
    } finally {
      destroyFileReaderPane('lf');
    }
  });
});

describe('file preview reads the file and watches its directory', () => {
  it('reads and watches the local path with no host argument', async () => {
    const readFile = vi.fn().mockResolvedValue({ ok: true, content: 'local' });
    const watchDir = vi.fn();
    // `fs: object`, not `unknown`: Object.assign's overloads need an object type,
    // and `unknown` matches neither.
    Object.assign((globalThis as unknown as { window: { finevibe: { fs: object } } }).window.finevibe.fs, {
      readFile, watchDir,
    });
    createFileReaderPane('local-pane', '/repo/local.ts');
    const instance = getFileReaderInstance('local-pane')!;
    document.body.appendChild(instance.element);
    try {
      showFileReaderPane('local-pane', false);
      await vi.waitFor(() => expect(instance.loaded).toBe(true));
      expect(readFile).toHaveBeenCalledWith('/repo/local.ts');
      expect(instance.element.textContent).toContain('local');
      expect(watchDir).toHaveBeenCalledWith('/repo');
    } finally {
      destroyFileReaderPane('local-pane');
    }
  });
});

// --- branch sweep: loadFile, paths and the body renderer ----------------------

const {
  hideAllFileReaderPanes,
  attachFileReaderToContainer,
  getFileReaderTextSelector,
  showGoToLineBar,
} = await import('./file-reader.js');
const { closeSessionIfFileMissing } = await import('../session-close.js');

function installFs(overrides: Record<string, unknown>): void {
  Object.assign((globalThis as unknown as { window: { finevibe: { fs: Record<string, unknown> } } }).window.finevibe.fs, overrides);
}

function bodyOf(instance: { element: HTMLElement }): HTMLElement {
  return instance.element.querySelector('.file-reader-body') as HTMLElement;
}

async function openPane(sessionId: string, filePath: string, targetLine?: number): Promise<NonNullable<ReturnType<typeof getFileReaderInstance>>> {
  createFileReaderPane(sessionId, filePath, targetLine);
  const instance = getFileReaderInstance(sessionId)!;
  document.body.appendChild(instance.element);
  return instance;
}

describe('file-reader load paths', () => {
  it('creates the pane once per session', () => {
    createFileReaderPane('dup-pane', '/repo/a.txt');
    const first = getFileReaderInstance('dup-pane')!;
    createFileReaderPane('dup-pane', '/repo/other.txt');
    expect(getFileReaderInstance('dup-pane')).toBe(first);
    expect(first.element.textContent).toContain('/repo/a.txt');
    destroyFileReaderPane('dup-pane');
  });

  it('resolves a relative path against the project, and degrades without one', async () => {
    const readFile = vi.fn().mockResolvedValue({ ok: true, content: 'x' });
    installFs({ readFile });
    const instance = await openPane('rel-path', 'docs/notes.md');
    try {
      showFileReaderPane('rel-path', false);
      await vi.waitFor(() => expect(readFile).toHaveBeenCalledWith('/repo/docs/notes.md'));
      expect(instance.resolvedPath).toBe('/repo/docs/notes.md');

      activeProject = null;
      const orphan = await openPane('no-project', 'docs/notes.md');
      showFileReaderPane('no-project', false);
      await Promise.resolve();
      expect(readFile).toHaveBeenCalledTimes(1);
      expect(orphan.resolvedPath).toBe('docs/notes.md');
    } finally {
      activeProject = { id: 'p1', path: '/repo' };
      destroyFileReaderPane('rel-path');
      destroyFileReaderPane('no-project');
    }
  });

  it('loadFile bails when the project is gone', async () => {
    const readFile = vi.fn();
    installFs({ readFile });
    activeProject = null;
    const instance = await openPane('no-project-load', '/repo/a.txt');
    try {
      showFileReaderPane('no-project-load', false);
      await Promise.resolve();
      expect(readFile).not.toHaveBeenCalled();
      expect(bodyOf(instance).textContent).toBe('');
      expect(instance.loaded).toBe(false);
    } finally {
      activeProject = { id: 'p1', path: '/repo' };
      destroyFileReaderPane('no-project-load');
    }
  });

  it('a second show does not re-read a loaded pane', async () => {
    const readFile = vi.fn().mockResolvedValue({ ok: true, content: 'body' });
    installFs({ readFile });
    const instance = await openPane('shown-twice', '/repo/a.txt');
    try {
      showFileReaderPane('shown-twice', false);
      await vi.waitFor(() => expect(instance.loaded).toBe(true));
      showFileReaderPane('shown-twice', false);
      await Promise.resolve();
      expect(readFile).toHaveBeenCalledTimes(1);
    } finally {
      destroyFileReaderPane('shown-twice');
    }
  });

  it('a deleted file closes the session instead of rendering', async () => {
    const readFile = vi.fn();
    installFs({ readFile });
    vi.mocked(closeSessionIfFileMissing).mockResolvedValue(true as never);
    const instance = await openPane('deleted', '/repo/gone.txt');
    try {
      showFileReaderPane('deleted', false);
      await vi.waitFor(() => expect(closeSessionIfFileMissing).toHaveBeenCalledWith('deleted', '/repo/gone.txt'));
      await Promise.resolve();
      expect(readFile).not.toHaveBeenCalled();
      expect(instance.loaded).toBe(false);
    } finally {
      vi.mocked(closeSessionIfFileMissing).mockResolvedValue(undefined as never);
      destroyFileReaderPane('deleted');
    }
  });

  it('renders a failed image read as a plain failure', async () => {
    installFs({ readImage: vi.fn().mockResolvedValue(null) });
    const instance = await openPane('bad-image', '/repo/pic.png');
    try {
      showFileReaderPane('bad-image', false);
      await vi.waitFor(() => expect(bodyOf(instance).textContent).toBe('Failed to load file'));
      expect(instance.loaded).toBe(false);
      expect(bodyOf(instance).textContent).toBe('Failed to load file');
      expect(instance.element.querySelector('img')).toBeNull();
    } finally {
      destroyFileReaderPane('bad-image');
    }
  });

  it('renders an image read as an <img> with the path as alt text', async () => {
    installFs({ readImage: vi.fn().mockResolvedValue({ dataUrl: 'data:image/png;base64,AAA' }) });
    const instance = await openPane('good-image', '/repo/pic.png');
    try {
      showFileReaderPane('good-image', false);
      await vi.waitFor(() => expect(instance.loaded).toBe(true));
      const img = instance.element.querySelector('img') as HTMLImageElement;
      expect(img.getAttribute('src')).toBe('data:image/png;base64,AAA');
      expect(img.alt).toBe('/repo/pic.png');
      expect(instance.loaded).toBe(true);
    } finally {
      destroyFileReaderPane('good-image');
    }
  });

  it('a binary file says it cannot be previewed, a missing one says it failed', async () => {
    installFs({ readFile: vi.fn().mockResolvedValue({ ok: false, reason: 'binary' }) });
    const binary = await openPane('binary-file', '/repo/blob.bin');
    try {
      showFileReaderPane('binary-file', false);
      await vi.waitFor(() => expect(binary.loaded).toBe(true));
      expect(bodyOf(binary).textContent).toBe('Unable to preview this file');
      expect(binary.unsupported).toBe(true);
    } finally {
      destroyFileReaderPane('binary-file');
    }

    installFs({ readFile: vi.fn().mockResolvedValue({ ok: false, reason: 'missing' }) });
    const missing = await openPane('missing-file', '/repo/gone.txt');
    try {
      showFileReaderPane('missing-file', false);
      await vi.waitFor(() => expect(missing.loaded).toBe(true));
      expect(bodyOf(missing).textContent).toBe('Failed to load file');
      expect(missing.unsupported).toBe(true);
    } finally {
      destroyFileReaderPane('missing-file');
    }
  });

  it('renderBody drops an image pane that never got a data url', async () => {
    installFs({ readFile: vi.fn().mockResolvedValue({ ok: true, content: 'text' }) });
    const instance = await openPane('imageless', '/repo/a.txt');
    try {
      showFileReaderPane('imageless', false);
      await vi.waitFor(() => expect(instance.loaded).toBe(true));
      // Re-render as an image pane with no payload: the body is cleared, not crashed.
      instance.kind = 'image';
      setFileReaderLine('imageless', 1);
      expect(bodyOf(instance).querySelector('img')).toBeNull();
    } finally {
      destroyFileReaderPane('imageless');
    }
  });
});

describe('file-reader pane chrome', () => {
  it('offers an HTML file to the embedded browser, and says nothing without a project', async () => {
    installFs({ readFile: vi.fn().mockResolvedValue({ ok: true, content: '<p>hi</p>' }) });
    const instance = await openPane('html-pane', '/repo/page.html');
    try {
      const openBtn = instance.element.querySelector('.file-reader-open-browser') as HTMLButtonElement;
      expect(openBtn).not.toBeNull();
      openBtn.click();
      await vi.waitFor(() => expect(addBrowserTabSession).toHaveBeenCalledWith('p1', expect.stringContaining('page.html')));

      addBrowserTabSession.mockClear();
      activeProject = null;
      openBtn.click();
      expect(addBrowserTabSession).not.toHaveBeenCalled();
    } finally {
      activeProject = { id: 'p1', path: '/repo' };
      destroyFileReaderPane('html-pane');
    }
  });

  it('toggles a markdown pane between rendered and raw, and only re-renders once loaded', async () => {
    installFs({ readFile: vi.fn().mockResolvedValue({ ok: true, content: '# Title\n\nbody text' }) });
    const instance = await openPane('md-pane', '/repo/README.md');
    try {
      const rendered = instance.element.querySelector('.file-reader-view-toggle button:first-child') as HTMLButtonElement;
      const raw = instance.element.querySelector('.file-reader-view-toggle button:last-child') as HTMLButtonElement;
      expect(instance.viewMode).toBe('rendered');

      // Not loaded yet: the toggle flips state without touching the body.
      raw.click();
      expect(instance.viewMode).toBe('raw');
      expect(raw.classList.contains('active')).toBe(true);
      expect(bodyOf(instance).querySelector('.file-reader-line')).toBeNull();

      showFileReaderPane('md-pane', false);
      await vi.waitFor(() => expect(instance.loaded).toBe(true));
      expect(bodyOf(instance).querySelector('.file-reader-line')).not.toBeNull();

      rendered.click();
      await vi.waitFor(() => expect(instance.element.querySelector('.file-reader-markdown')).not.toBeNull());
      expect(rendered.classList.contains('active')).toBe(true);
      expect(getFileReaderTextSelector('md-pane')).toContain('.file-reader-markdown');

      // A target line in rendered mode must not force a raw re-render.
      setFileReaderLine('md-pane', 1);
      expect(instance.element.querySelector('.file-reader-markdown')).not.toBeNull();
    } finally {
      destroyFileReaderPane('md-pane');
    }
  });

  it('unwatches the directory and forgets the pane on destroy', async () => {
    const unwatchDir = vi.fn();
    installFs({ readFile: vi.fn().mockResolvedValue({ ok: true, content: 'x' }), unwatchDir });
    const instance = await openPane('destroyed', '/repo/sub/a.txt');
    showFileReaderPane('destroyed', false);
    await vi.waitFor(() => expect(instance.loaded).toBe(true));

    destroyFileReaderPane('destroyed');
    expect(unwatchDir).toHaveBeenCalledWith('/repo/sub');
    destroyFileReaderPane('destroyed');
    expect(unwatchDir).toHaveBeenCalledTimes(1);
  });

  it('destroying a pane that was never shown does not unwatch', () => {
    createFileReaderPane('never-shown', '/repo/a.txt');
    expect(() => destroyFileReaderPane('never-shown')).not.toThrow();
    destroyFileReaderPane('never-shown');
  });

  it('hide/attach only touch live panes', async () => {
    installFs({ readFile: vi.fn().mockResolvedValue({ ok: true, content: 'x' }) });
    const instance = await openPane('hidden-pane', '/repo/a.txt');
    const container = document.createElement('div');

    attachFileReaderToContainer('ghost-pane', container);
    expect(container.children).toHaveLength(0);
    hideAllFileReaderPanes();
    expect(instance.element.style.display).toBe('none');

    showFileReaderPane('hidden-pane', true);
    expect(instance.element.style.display).toBe('flex');
    expect(instance.element.classList.contains('split')).toBe(true);

    attachFileReaderToContainer('hidden-pane', container);
    expect(instance.element.parentElement).toBe(container);
    attachFileReaderToContainer('hidden-pane', container);
    expect(container.children).toHaveLength(1);

    showFileReaderPane('hidden-pane', false);
    expect(instance.element.classList.contains('split')).toBe(false);
    showFileReaderPane('hidden-pane', false);
    await vi.waitFor(() => expect(instance.loaded).toBe(true));

    hideAllFileReaderPanes();
    destroyFileReaderPane('hidden-pane');
  });
});

describe('file-reader line navigation', () => {
  async function linesPane(sessionId: string, lines: number): Promise<NonNullable<ReturnType<typeof getFileReaderInstance>>> {
    installFs({ readFile: vi.fn().mockResolvedValue({ ok: true, content: Array.from({ length: lines }, (_, i) => `L${i + 1}`).join('\n') }) });
    return openPane(sessionId, '/repo/small.txt');
  }

  it('ignores an unknown session and a line of zero', async () => {
    setFileReaderLine('ghost-pane', 5);
    expect(getFileReaderTextSelector('ghost-pane')).toBe('.file-reader-line-text');

    const instance = await linesPane('nav-zero', 5);
    try {
      setFileReaderLine('nav-zero', 3);
      expect(instance.loaded).toBe(false);
      expect(instance.targetLine).toBe(3);

      showFileReaderPane('nav-zero', false);
      await vi.waitFor(() => expect(instance.loaded).toBe(true));
      const before = (instance.element.querySelector('.file-reader-line-highlight') as HTMLElement).textContent;
      expect(before).toBe('3L3'); // the load already jumped to the target line

      // Line 0 is not a line: the guard returns before re-highlighting.
      setFileReaderLine('nav-zero', 0);
      expect((instance.element.querySelector('.file-reader-line-highlight') as HTMLElement).textContent).toBe(before);
    } finally {
      destroyFileReaderPane('nav-zero');
    }
  });

  it('highlights an in-range line without re-rendering, and re-pages an out-of-range one', async () => {
    const instance = await linesPane('nav-range', 5);
    try {
      showFileReaderPane('nav-range', false);
      await vi.waitFor(() => expect(instance.loaded).toBe(true));

      setFileReaderLine('nav-range', 2);
      const highlighted = instance.element.querySelector('.file-reader-line-highlight') as HTMLElement;
      expect(highlighted.textContent).toBe('2L2');

      // Out of range: the preview re-pages, then the line is highlighted there.
      setFileReaderLine('nav-range', 999999);
      expect(instance.element.querySelector('.file-reader-line-highlight')).toBeNull();

      setFileReaderLine('nav-range', 4);
      expect((instance.element.querySelector('.file-reader-line-highlight') as HTMLElement).textContent).toBe('4L4');
    } finally {
      destroyFileReaderPane('nav-range');
    }
  });

  it('a target line past the end of a short file leaves nothing highlighted', async () => {
    const instance = await linesPane('nav-past-end', 3);
    try {
      showFileReaderPane('nav-past-end', false);
      await vi.waitFor(() => expect(instance.loaded).toBe(true));
      setFileReaderLine('nav-past-end', 500);
      expect(instance.element.querySelector('.file-reader-line-highlight')).toBeNull();
      expect(instance.previewFirstLine).toBeLessThan(500);
    } finally {
      destroyFileReaderPane('nav-past-end');
    }
  });

  it('search selectors follow the pane kind', async () => {
    installFs({ readFile: vi.fn().mockResolvedValue({ ok: true, content: 'text' }) });
    const raw = await openPane('sel-raw', '/repo/a.txt');
    const image = await openPane('sel-image', '/repo/a.png');
    try {
      expect(getFileReaderTextSelector('sel-raw')).toBe('.file-reader-line-text');
      expect(getFileReaderTextSelector('sel-image')).toBe('.file-reader-no-search');

      raw.unsupported = true;
      expect(getFileReaderTextSelector('sel-raw')).toBe('.file-reader-no-search');
      raw.unsupported = false;

      showFileReaderPane('sel-image', false);
      await vi.waitFor(() => expect(image.loaded).toBe(true));
      expect(getFileReaderTextSelector('sel-image')).toBe('.file-reader-no-search');
    } finally {
      destroyFileReaderPane('sel-raw');
      destroyFileReaderPane('sel-image');
    }
  });
});

describe('file-reader go-to-line bar', () => {
  const barOf = (instance: { element: HTMLElement }) => instance.element.querySelector('.goto-line-bar') as HTMLElement;
  const inputOf = (instance: { element: HTMLElement }) => instance.element.querySelector('.goto-line-bar input') as HTMLInputElement;
  const key = (input: HTMLInputElement, init: KeyboardEventInit) => {
    const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
    input.dispatchEvent(event);
    return event;
  };

  it('refuses to open for an unknown, image or rendered pane', async () => {
    showGoToLineBar('ghost-pane');
    expect(document.querySelector('.goto-line-bar')).toBeNull();

    installFs({ readImage: vi.fn().mockResolvedValue({ dataUrl: 'data:image/png;base64,AA' }) });
    const image = await openPane('gtl-image', '/repo/a.png');
    try {
      showFileReaderPane('gtl-image', false);
      await vi.waitFor(() => expect(image.loaded).toBe(true));
      showGoToLineBar('gtl-image');
      expect(barOf(image)).toBeNull();
    } finally {
      destroyFileReaderPane('gtl-image');
    }

    installFs({ readFile: vi.fn().mockResolvedValue({ ok: true, content: '# T\n\ntext' }) });
    const md = await openPane('gtl-md', '/repo/a.md');
    try {
      showGoToLineBar('gtl-md'); // rendered mode: no line numbers to jump to
      expect(barOf(md)).toBeNull();

      md.unsupported = true;
      showGoToLineBar('gtl-md');
      expect(barOf(md)).toBeNull();
      md.unsupported = false;
    } finally {
      destroyFileReaderPane('gtl-md');
    }
  });

  it('reuses one bar, jumps on Enter and hides on Escape', async () => {
    installFs({ readFile: vi.fn().mockResolvedValue({ ok: true, content: Array.from({ length: 20 }, (_, i) => `L${i + 1}`).join('\n') }) });
    const instance = await openPane('gtl-raw', '/repo/a.txt');
    try {
      showFileReaderPane('gtl-raw', false);
      await vi.waitFor(() => expect(instance.loaded).toBe(true));

      showGoToLineBar('gtl-raw');
      const bar = barOf(instance);
      const input = inputOf(instance);
      expect(bar).not.toBeNull();
      expect(document.querySelectorAll('.goto-line-bar')).toHaveLength(1);

      // Second call reuses the bar instead of stacking a second one.
      showGoToLineBar('gtl-raw');
      expect(barOf(instance)).toBe(bar);
      expect(document.querySelectorAll('.goto-line-bar')).toHaveLength(1);

      input.value = 'not-a-number';
      key(input, { key: 'Enter' });
      expect(instance.targetLine).toBeUndefined();
      expect(bar.classList.contains('hidden')).toBe(true);

      showGoToLineBar('gtl-raw');
      input.value = '0';
      key(input, { key: 'Enter' });
      expect(instance.targetLine).toBeUndefined();

      showGoToLineBar('gtl-raw');
      input.value = '7';
      const enter = key(input, { key: 'Enter' });
      expect(enter.defaultPrevented).toBe(true);
      expect(instance.targetLine).toBe(7);
      expect((instance.element.querySelector('.file-reader-line-highlight') as HTMLElement).textContent).toBe('7L7');

      showGoToLineBar('gtl-raw');
      const escEvent = key(inputOf(instance), { key: 'Escape' });
      expect(escEvent.defaultPrevented).toBe(true);
      expect(bar.classList.contains('hidden')).toBe(true);

      showGoToLineBar('gtl-raw');
      const selectAll = key(inputOf(instance), { key: 'l', ctrlKey: true });
      expect(selectAll.defaultPrevented).toBe(true);
    } finally {
      destroyFileReaderPane('gtl-raw');
    }
  });

  it('the close button hides the bar and a stale click after destroy is inert', async () => {
    installFs({ readFile: vi.fn().mockResolvedValue({ ok: true, content: 'L1\nL2' }) });
    const instance = await openPane('gtl-close', '/repo/a.txt');
    try {
      showGoToLineBar('gtl-close');
      const closeBtn = instance.element.querySelector('.goto-line-bar .search-close-btn') as HTMLButtonElement;
      closeBtn.click();
      expect(barOf(instance).classList.contains('hidden')).toBe(true);

      destroyFileReaderPane('gtl-close');
      expect(instance.element.querySelector('.goto-line-bar')).toBeNull();
      // The detached button still holds its listener; the bar entry is gone.
      expect(() => closeBtn.click()).not.toThrow();
    } finally {
      destroyFileReaderPane('gtl-close');
    }
  });
});

describe('file-reader fs watcher and token badge', () => {
  it('ignores changes that match no loaded pane', async () => {
    const readFile = vi.fn().mockResolvedValue({ ok: true, content: 'v1' });
    installFs({ readFile });
    const instance = await openPane('watched', '/repo/watched.txt');
    const fireFsChange = fsChangeHandlers[fsChangeHandlers.length - 1]!;
    try {
      showFileReaderPane('watched', false);
      await vi.waitFor(() => expect(instance.loaded).toBe(true));

      fireFsChange([{ path: '/repo/other.txt' }]);
      await Promise.resolve();
      expect(readFile).toHaveBeenCalledTimes(1);

      fireFsChange([{ path: '/repo/watched.txt' }, { path: '/repo/again.txt' }]);
      await vi.waitFor(() => expect(readFile).toHaveBeenCalledTimes(2));
    } finally {
      destroyFileReaderPane('watched');
    }
  });

  it('labels an over-sized file as too large to count', async () => {
    const readFile = vi.fn().mockResolvedValue({ ok: true, content: 'small' });
    installFs({ readFile });
    const instance = await openPane('huge', '/repo/huge.txt');
    try {
      showFileReaderPane('huge', false);
      await vi.waitFor(() => expect(instance.loaded).toBe(true));
      const badge = instance.element.querySelector('.file-reader-token-badge') as HTMLElement;
      expect(badge.style.display).toBe('');
      expect(badge.textContent).toMatch(/tokens$/);

      // 10 MiB + 1 char in ONE line, with a selection parked on the body so
      // renderBody bails instead of building a 10-million-character row.
      readFile.mockResolvedValue({ ok: true, content: 'x'.repeat(10 * 1024 * 1024 + 1) });
      const body = bodyOf(instance);
      const range = document.createRange();
      range.setStart(body, 0);
      range.setEnd(body, Math.min(1, body.childNodes.length));
      const sel = window.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(range);
      try {
        fsChangeHandlers[fsChangeHandlers.length - 1]!([{ path: '/repo/huge.txt' }]);
        await vi.waitFor(() => expect(badge.textContent).toBe('too large to count'));
        expect(body.querySelector('.file-reader-line')).not.toBeNull(); // still the small render
      } finally {
        sel.removeAllRanges();
      }
    } finally {
      destroyFileReaderPane('huge');
    }
  });
});

describe('file-reader residual branches', () => {
  it('shows nothing for an unknown pane, even with a target line', async () => {
    expect(() => showFileReaderPane('ghost-pane', false)).not.toThrow();
    expect(() => showFileReaderPane('ghost-pane', true)).not.toThrow();
  });

  it('a target line with no project never jumps', async () => {
    installFs({ readFile: vi.fn() });
    activeProject = null;
    const instance = await openPane('jump-no-project', '/repo/a.txt', 5);
    try {
      showFileReaderPane('jump-no-project', false);
      await Promise.resolve();
      expect(instance.loaded).toBe(false);
      expect(instance.element.querySelector('.file-reader-line-highlight')).toBeNull();
    } finally {
      activeProject = { id: 'p1', path: '/repo' };
      destroyFileReaderPane('jump-no-project');
    }
  });

  it('a selection outside the reader body does not freeze the re-render', async () => {
    installFs({ readFile: vi.fn().mockResolvedValue({ ok: true, content: 'L1\nL2\nL3' }) });
    const instance = await openPane('sel-outside', '/repo/a.txt');
    try {
      showFileReaderPane('sel-outside', false);
      await vi.waitFor(() => expect(instance.loaded).toBe(true));

      const outside = document.createElement('p');
      outside.textContent = 'unrelated page text';
      document.body.appendChild(outside);
      const range = document.createRange();
      range.setStart(outside.firstChild!, 0);
      range.setEnd(outside.firstChild!, 5);
      const sel = window.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(range);
      try {
        // Out of range forces a re-page; the selection is elsewhere, so it runs.
        setFileReaderLine('sel-outside', 99);
        expect(instance.element.querySelectorAll('.file-reader-line').length).toBeGreaterThan(0);
      } finally {
        sel.removeAllRanges();
        outside.remove();
      }
    } finally {
      destroyFileReaderPane('sel-outside');
    }
  });

  it('a markdown file link with no project opens nothing', async () => {
    activeProject = null;
    await clickFirstLink('[x](../README.md)', '/repo/docs');
    await vi.waitFor(() => expect(openExternal).not.toHaveBeenCalled());
    expect(addFileReaderSession).not.toHaveBeenCalled();
    activeProject = { id: 'p1', path: '/repo' };
  });

  it('an image pane re-rendered with no payload stays empty', async () => {
    installFs({ readFile: vi.fn().mockResolvedValue({ ok: true, content: 'L1\nL2\nL3' }) });
    const instance = await openPane('imageless-render', '/repo/a.txt');
    try {
      showFileReaderPane('imageless-render', false);
      await vi.waitFor(() => expect(instance.loaded).toBe(true));

      instance.kind = 'image';
      // Out of range forces renderBody through the image branch.
      setFileReaderLine('imageless-render', 99);
      expect(bodyOf(instance).querySelector('img')).toBeNull();
      expect(bodyOf(instance).querySelector('.file-reader-line')).toBeNull();
    } finally {
      destroyFileReaderPane('imageless-render');
    }
  });
});
