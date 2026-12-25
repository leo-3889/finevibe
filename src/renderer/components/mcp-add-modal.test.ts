// @vitest-environment jsdom
// mcp-add-modal.ts is the "Add MCP Server" dialog, rebuilt on createModalShell +
// bindModalDismiss (OPEN-22 closed 2026-12-16). Every assertion here is about
// behaviour the dialog keeps: which fields exist, what the type radio swaps,
// what Enter and Cancel do, which validation messages appear, and exactly what
// reaches the main process. Nothing keys off the overlay's internal markup.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';

const h = vi.hoisted(() => ({
  activeProject: null as { path: string } | null,
  unregisters: [] as (() => void)[],
  escHandlers: [] as (() => void)[],
}));

vi.mock('../state.js', () => ({
  appState: {
    get activeProject() {
      return h.activeProject;
    },
  },
}));

vi.mock('./modal-manager.js', () => ({
  pushModal(entry: { onEscape?: () => void }) {
    h.escHandlers.push(entry.onEscape!);
    const fn = vi.fn(() => {
      h.escHandlers = h.escHandlers.filter((cb) => cb !== entry.onEscape);
    });
    h.unregisters.push(fn);
    return fn;
  },
  // Mirrors the real bindModalDismiss contract the rebuilt modal uses: the
  // close callback is the ESC entry, the returned teardown unregisters it
  // (idempotent, like the real one) so the ESC/unregister assertions hold.
  bindModalDismiss({ onClose }: { onClose: () => void; closeOnOverlayClick?: boolean }) {
    h.escHandlers.push(onClose);
    let removed = false;
    const fn = vi.fn(() => {
      if (removed) return;
      removed = true;
      h.escHandlers = h.escHandlers.filter((cb) => cb !== onClose);
    });
    h.unregisters.push(fn);
    return fn;
  },
}));

interface McpApi {
  addServer: Mock;
}

let addServer: McpApi['addServer'];
let showMcpAddModal: (onAdded: () => void, configDir?: string) => void;

function overlay(): HTMLElement {
  const el = document.getElementById('mcp-add-overlay');
  if (!el) throw new Error('overlay is not open');
  return el;
}

function isOpen(): boolean {
  const el = document.getElementById('mcp-add-overlay');
  return !!el && el.style.display !== 'none';
}

function field<T extends HTMLElement = HTMLInputElement>(id: string): T {
  return overlay().querySelector<T>(`#${id}`)!;
}

function errorText(): string {
  return field('mcp-add-error').style.display === 'none' ? '' : field('mcp-add-error').textContent!;
}

function radio(name: string, value: string): HTMLInputElement {
  return overlay().querySelector<HTMLInputElement>(`input[name="${name}"][value="${value}"]`)!;
}

/** Buttons are found by their accessible label, not by id, so a rebuild is free. */
function button(label: string): HTMLButtonElement {
  const btn = [...overlay().querySelectorAll('button')].find((b) => b.textContent!.trim() === label);
  if (!btn) throw new Error(`no button labelled "${label}"`);
  return btn;
}

/** submit() is async; the click handler does not return its promise. */
async function settle(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

beforeEach(async () => {
  document.body.innerHTML = '';
  h.activeProject = null;
  h.unregisters = [];
  h.escHandlers = [];
  addServer = vi.fn(async () => ({ success: true })) as McpApi['addServer'];
  (globalThis as unknown as { window: { finevibe: { mcp: McpApi } } }).window.finevibe = { mcp: { addServer } };
  // Module-level state (the open overlay, the pending cleanup, the add callback)
  // has to be per-test, otherwise one test's modal leaks into the next.
  vi.resetModules();
  ({ showMcpAddModal } = await import('./mcp-add-modal.js'));
});

describe('showMcpAddModal - rendering', () => {
  it('opens with the stdio fields, the env textarea and user scope preselected', () => {
    showMcpAddModal(vi.fn());

    expect(isOpen()).toBe(true);
    expect(field('mcp-add-name')).toBeTruthy();
    expect(field('mcp-add-command')).toBeTruthy();
    expect(field('mcp-add-args')).toBeTruthy();
    expect(field('mcp-add-env').tagName).toBe('TEXTAREA');
    expect(radio('mcp-add-type', 'stdio').checked).toBe(true);
    expect(radio('mcp-add-scope', 'user').checked).toBe(true);
    expect(errorText()).toBe('');
  });

  it('replaces the transport fields when the type radio changes, and back again', () => {
    showMcpAddModal(vi.fn());

    radio('mcp-add-type', 'sse').checked = true;
    radio('mcp-add-type', 'sse').dispatchEvent(new Event('change', { bubbles: true }));
    expect(field('mcp-add-url')).toBeTruthy();
    expect(overlay().querySelector('#mcp-add-command')).toBeNull();

    radio('mcp-add-type', 'stdio').checked = true;
    radio('mcp-add-type', 'stdio').dispatchEvent(new Event('change', { bubbles: true }));
    expect(field('mcp-add-command')).toBeTruthy();
    expect(overlay().querySelector('#mcp-add-url')).toBeNull();
  });

  it('focuses the name field on open and hands focus back to the opener on close', () => {
    const opener = document.createElement('button');
    document.body.appendChild(opener);
    opener.focus();

    showMcpAddModal(vi.fn());
    expect(document.activeElement).toBe(field('mcp-add-name'));

    button('Cancel').click();
    expect(document.activeElement).toBe(opener);
  });

  it('reuses one overlay node across opens instead of stacking a second', () => {
    showMcpAddModal(vi.fn());
    const first = overlay();
    button('Cancel').click();
    showMcpAddModal(vi.fn());
    expect(overlay()).toBe(first);
    expect(document.querySelectorAll('#mcp-add-overlay')).toHaveLength(1);
  });
});

describe('showMcpAddModal - dismissal', () => {
  it('Cancel hides the dialog, unregisters the escape entry and calls nothing', () => {
    const onAdded = vi.fn();
    showMcpAddModal(onAdded);
    expect(h.unregisters).toHaveLength(1);

    button('Cancel').click();

    expect(isOpen()).toBe(false);
    expect(h.unregisters[0]).toHaveBeenCalledTimes(1);
    expect(addServer).not.toHaveBeenCalled();
    expect(onAdded).not.toHaveBeenCalled();
  });

  it('Escape dismisses through the modal manager entry it registered', () => {
    showMcpAddModal(vi.fn());
    expect(h.escHandlers).toHaveLength(1);

    h.escHandlers[0]();

    expect(isOpen()).toBe(false);
    expect(h.unregisters[0]).toHaveBeenCalledTimes(1);
  });

  it('tears down the previous open when the dialog is re-opened', () => {
    showMcpAddModal(vi.fn());
    showMcpAddModal(vi.fn());

    expect(h.unregisters[0]).toHaveBeenCalledTimes(1);
    // Only the newest registration is still live, so ESC closes exactly once.
    expect(h.escHandlers).toHaveLength(1);
    h.escHandlers[0]();
    expect(isOpen()).toBe(false);
  });
});

describe('showMcpAddModal - submit validation', () => {
  function openAndFill(overrides: { type?: 'stdio' | 'sse'; scope?: 'user' | 'project' } = {}): void {
    showMcpAddModal(vi.fn());
    field('mcp-add-name').value = 'github';
    if (overrides.type === 'sse') {
      radio('mcp-add-type', 'sse').checked = true;
      radio('mcp-add-type', 'sse').dispatchEvent(new Event('change', { bubbles: true }));
    }
    if (overrides.scope === 'project') {
      radio('mcp-add-scope', 'project').checked = true;
    }
  }

  it('refuses an empty name without calling the main process', async () => {
    showMcpAddModal(vi.fn());
    button('Add').click();
    await settle();

    expect(errorText()).toBe('Name is required');
    expect(isOpen()).toBe(true);
    expect(addServer).not.toHaveBeenCalled();
  });

  it('ignores a name that is only whitespace', async () => {
    showMcpAddModal(vi.fn());
    field('mcp-add-name').value = '   ';
    button('Add').click();
    await settle();

    expect(errorText()).toBe('Name is required');
    expect(addServer).not.toHaveBeenCalled();
  });

  it('requires a command for stdio and a URL for sse', async () => {
    openAndFill();
    button('Add').click();
    await settle();
    expect(errorText()).toBe('Command is required');
    expect(addServer).not.toHaveBeenCalled();

    openAndFill({ type: 'sse' });
    button('Add').click();
    await settle();
    expect(errorText()).toBe('URL is required');
    expect(addServer).not.toHaveBeenCalled();
  });

  it('refuses project scope when no project is active', async () => {
    openAndFill({ scope: 'project' });
    field('mcp-add-command').value = 'npx';
    button('Add').click();
    await settle();

    expect(errorText()).toBe('No active project for project scope');
    expect(addServer).not.toHaveBeenCalled();
  });

  it('rejects an env line with no separator', async () => {
    openAndFill();
    field('mcp-add-command').value = 'npx';
    field<HTMLTextAreaElement>('mcp-add-env').value = 'GITHUB_TOKEN';
    button('Add').click();
    await settle();

    expect(errorText()).toBe('Invalid env var: GITHUB_TOKEN');
    expect(addServer).not.toHaveBeenCalled();
  });

  it('reports the main process failure and keeps the dialog open', async () => {
    addServer.mockResolvedValue({ success: false, error: 'name already exists' });
    const onAdded = vi.fn();
    showMcpAddModal(onAdded);
    field('mcp-add-name').value = 'github';
    field('mcp-add-command').value = 'npx';

    button('Add').click();
    await settle();

    expect(errorText()).toBe('name already exists');
    expect(isOpen()).toBe(true);
    expect(onAdded).not.toHaveBeenCalled();
  });

  it('falls back to a generic message when the failure carries no text', async () => {
    addServer.mockResolvedValue({ success: false });
    const onAdded = vi.fn();
    showMcpAddModal(onAdded);
    field('mcp-add-name').value = 'github';
    field('mcp-add-command').value = 'npx';

    button('Add').click();
    await settle();

    expect(errorText()).toBe('Failed to add server');
    expect(isOpen()).toBe(true);
  });
});

describe('showMcpAddModal - successful add', () => {
  it('splits stdio args and closes on success', async () => {
    const onAdded = vi.fn();
    showMcpAddModal(onAdded, '/cfg/dir');
    field('mcp-add-name').value = '  github  ';
    field('mcp-add-command').value = ' npx ';
    field('mcp-add-args').value = '-y   @modelcontextprotocol/server-github';

    button('Add').click();
    await settle();

    expect(addServer).toHaveBeenCalledWith(
      'github',
      { command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'] },
      'user',
      undefined,
      '/cfg/dir',
    );
    expect(isOpen()).toBe(false);
    expect(h.unregisters[0]).toHaveBeenCalledTimes(1);
    expect(onAdded).toHaveBeenCalledTimes(1);
  });

  it('sends an empty arg list when no args were typed', async () => {
    showMcpAddModal(vi.fn());
    field('mcp-add-name').value = 'github';
    field('mcp-add-command').value = 'npx';

    button('Add').click();
    await settle();

    expect(addServer.mock.calls[0][1]).toEqual({ command: 'npx', args: [] });
  });

  it('sends the URL for sse and no args key', async () => {
    showMcpAddModal(vi.fn());
    field('mcp-add-name').value = 'local';
    radio('mcp-add-type', 'sse').checked = true;
    radio('mcp-add-type', 'sse').dispatchEvent(new Event('change', { bubbles: true }));
    field('mcp-add-url').value = 'http://localhost:3000/sse';

    button('Add').click();
    await settle();

    expect(addServer).toHaveBeenCalledWith('local', { url: 'http://localhost:3000/sse' }, 'user', undefined, undefined);
  });

  it('parses env lines, skipping blanks and splitting on the first equals sign only', async () => {
    showMcpAddModal(vi.fn());
    field('mcp-add-name').value = 'github';
    field('mcp-add-command').value = 'npx';
    field<HTMLTextAreaElement>('mcp-add-env').value = '  A=1\n\nB=https://x/?a=1&b=2\n';

    button('Add').click();
    await settle();

    expect(addServer.mock.calls[0][1]).toEqual({
      command: 'npx',
      args: [],
      env: { A: '1', B: 'https://x/?a=1&b=2' },
    });
  });

  it('omits env entirely when the textarea is blank', async () => {
    showMcpAddModal(vi.fn());
    field('mcp-add-name').value = 'github';
    field('mcp-add-command').value = 'npx';
    field<HTMLTextAreaElement>('mcp-add-env').value = '   \n  \n';

    button('Add').click();
    await settle();

    expect(addServer.mock.calls[0][1]).toEqual({ command: 'npx', args: [] });
    expect('env' in (addServer.mock.calls[0][1] as object)).toBe(false);
  });

  it('passes the active project path for project scope', async () => {
    h.activeProject = { path: '/repo/x' };
    showMcpAddModal(vi.fn());
    field('mcp-add-name').value = 'github';
    field('mcp-add-command').value = 'npx';
    radio('mcp-add-scope', 'project').checked = true;

    button('Add').click();
    await settle();

    expect(addServer).toHaveBeenCalledWith('github', { command: 'npx', args: [] }, 'project', '/repo/x', undefined);
  });
});

describe('showMcpAddModal - keyboard', () => {
  function enter(target: HTMLElement = field('mcp-add-name')): void {
    target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  }

  it('Enter in a text field submits', async () => {
    const onAdded = vi.fn();
    showMcpAddModal(onAdded);
    field('mcp-add-name').value = 'github';
    field('mcp-add-command').value = 'npx';

    enter();
    await settle();

    expect(addServer).toHaveBeenCalled();
    expect(onAdded).toHaveBeenCalledTimes(1);
  });

  it('Enter inside the env textarea types a newline instead of submitting', async () => {
    showMcpAddModal(vi.fn());
    field('mcp-add-name').value = 'github';
    field('mcp-add-command').value = 'npx';

    enter(field<HTMLTextAreaElement>('mcp-add-env'));
    await settle();

    expect(addServer).not.toHaveBeenCalled();
    expect(isOpen()).toBe(true);
  });

  it('other keys are left alone', async () => {
    showMcpAddModal(vi.fn());
    field('mcp-add-name').value = 'github';
    field('mcp-add-command').value = 'npx';

    field('mcp-add-name').dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true }));
    await settle();

    expect(addServer).not.toHaveBeenCalled();
  });
});