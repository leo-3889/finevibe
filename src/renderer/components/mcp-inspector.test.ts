// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Mock } from 'vitest';
import {
  createInspectorPane,
  destroyInspectorPane,
  getInspectorInstance,
  disconnectInspector,
  showInspectorPane,
  hideAllInspectorPanes,
  attachInspectorToContainer,
} from './mcp-inspector.js';

interface McpApi {
  connect: Mock;
  disconnect: Mock;
  listTools: Mock;
  listResources: Mock;
  listPrompts: Mock;
  callTool: Mock;
  readResource: Mock;
  getPrompt: Mock;
}

let mcp: McpApi;

function defer<T = unknown>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function flush(): Promise<void> {
  return new Promise((resolve) => queueMicrotask(resolve));
}

beforeEach(() => {
  mcp = {
    connect: vi.fn(async () => ({ success: true })),
    disconnect: vi.fn(async () => ({ success: true })),
    listTools: vi.fn(async () => ({ success: true, data: [] })),
    listResources: vi.fn(async () => ({ success: true, data: [] })),
    listPrompts: vi.fn(async () => ({ success: true, data: [] })),
    callTool: vi.fn(async () => ({ success: true, data: null })),
    readResource: vi.fn(async () => ({ success: true, data: null })),
    getPrompt: vi.fn(async () => ({ success: true, data: null })),
  };
  (globalThis as unknown as { window: { finevibe: { mcp: McpApi } } }).window.finevibe = { mcp };
  document.body.innerHTML = '';
});

function startConnect(sessionId: string): { done: (result?: unknown) => void } {
  createInspectorPane(sessionId);
  const instance = getInspectorInstance(sessionId)!;
  document.body.appendChild(instance.element);
  const pane = instance.element;
  (pane.querySelector('.mcp-url-input') as HTMLInputElement).value = 'http://localhost:3000/mcp';
  const d = defer();
  mcp.connect.mockReturnValue(d.promise);
  (pane.querySelector('.mcp-connect-btn') as HTMLButtonElement).click();
  return { done: (result?: unknown) => d.resolve(result) };
}

describe('mcp-inspector lifecycle', () => {
  it('destroying the pane while connecting requests a disconnect', () => {
    startConnect('s1');
    expect(mcp.connect).toHaveBeenCalledWith('s1', 'http://localhost:3000/mcp');

    destroyInspectorPane('s1');

    expect(mcp.disconnect).toHaveBeenCalledWith('s1');
    expect(getInspectorInstance('s1')).toBeUndefined();
  });

  it('ignores a connect completion after the pane was destroyed', async () => {
    const { done } = startConnect('s1');
    destroyInspectorPane('s1');

    done({ success: true });
    await flush();

    expect(getInspectorInstance('s1')).toBeUndefined();
  });

  it('disconnectInspector requests a disconnect even while connecting', async () => {
    startConnect('s1');

    await disconnectInspector('s1');

    expect(mcp.disconnect).toHaveBeenCalledWith('s1');
    expect(getInspectorInstance('s1')?.connected).toBe(false);
  });
  it('a stale completion does not flip a recreated pane to connected', async () => {
    const { done } = startConnect('s1');
    destroyInspectorPane('s1');
    createInspectorPane('s1');
    const pane = getInspectorInstance('s1')!.element;
    document.body.appendChild(pane);

    done({ success: true });
    await flush();

    expect(getInspectorInstance('s1')?.connected).toBe(false);
    expect((pane.querySelector('.mcp-connect-btn') as HTMLButtonElement).textContent).toBe('Connect');
  });

  it('destroy then recreate the same id connects fresh', async () => {
    createInspectorPane('s1');
    destroyInspectorPane('s1');
    expect(mcp.disconnect).toHaveBeenCalledWith('s1');

    const { done } = startConnect('s1');
    done({ success: true });
    await flush();

    expect(getInspectorInstance('s1')?.connected).toBe(true);
  });
});

describe('mcp-inspector refreshLists (UI3-8)', () => {
  // The module-level `instances` map survives the beforeEach DOM reset, so this
  // suite uses its own session id: the tests above leave a connected 's1' behind.
  it('a pane destroyed while the lists load is never rendered into', async () => {
    createInspectorPane('s-refresh');
    const pane = getInspectorInstance('s-refresh')!.element;
    document.body.appendChild(pane);
    (pane.querySelector('.mcp-url-input') as HTMLInputElement).value = 'http://localhost:3000/mcp';

    const connect = defer();
    const lists = [defer(), defer(), defer()];
    mcp.connect.mockReturnValue(connect.promise);
    mcp.listTools.mockReturnValue(lists[0].promise);
    mcp.listResources.mockReturnValue(lists[1].promise);
    mcp.listPrompts.mockReturnValue(lists[2].promise);

    (pane.querySelector('.mcp-connect-btn') as HTMLButtonElement).click();
    connect.resolve({ success: true });
    await vi.waitFor(() => expect(mcp.listTools).toHaveBeenCalledWith('s-refresh'));

    const content = pane.querySelector('.mcp-inspector-content') as HTMLElement;
    destroyInspectorPane('s-refresh');
    const htmlAtDestroy = content.innerHTML;

    for (const l of lists) l.resolve({ success: true, data: [{ name: 'echo' }] });
    await vi.waitFor(() => expect(mcp.disconnect).toHaveBeenCalledWith('s-refresh'));
    await flush();

    // UI3-8: refreshLists used to write the dead pane's content and nav counts,
    // and doConnect then re-enabled the destroyed pane's Connect button.
    expect(content.innerHTML).toBe(htmlAtDestroy);
    expect(content.querySelector('.mcp-card')).toBeNull();
    expect(Array.from(pane.querySelectorAll('.mcp-nav-count')).map(c => c.textContent))
      .toEqual(['0', '0', '0']);
    expect((pane.querySelector('.mcp-connect-btn') as HTMLButtonElement).disabled).toBe(true);
  });
});

describe('mcp-inspector late results (CI-13)', () => {
  // The card bodies are built per instance, so a result that lands after the
  // pane was destroyed (or after the same session id was re-opened with a fresh
  // instance) has to be dropped: writing it re-animates dead DOM and, on a
  // re-open, the late value has nothing to do with the live card.
  async function connectedCard(sessionId: string): Promise<HTMLElement> {
    createInspectorPane(sessionId);
    const pane = getInspectorInstance(sessionId)!.element;
    document.body.appendChild(pane);
    mcp.listTools.mockResolvedValue({ success: true, data: [{ name: 'echo' }] });
    (pane.querySelector('.mcp-url-input') as HTMLInputElement).value = 'http://localhost:3000/mcp';
    (pane.querySelector('.mcp-connect-btn') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(pane.querySelector('.mcp-card')).not.toBeNull());
    (pane.querySelector('.mcp-card-header') as HTMLElement).click();
    return pane;
  }

  it('drops a tool result that lands after the pane was destroyed', async () => {
    const pane = await connectedCard('s-call');
    const exec = pane.querySelector('.mcp-exec-btn') as HTMLButtonElement;
    const resultPre = pane.querySelector('.mcp-result') as HTMLElement;
    const call = defer();
    mcp.callTool.mockReturnValue(call.promise);

    exec.click();
    expect(resultPre.textContent).toBe('Loading...');

    destroyInspectorPane('s-call');
    call.resolve({ success: true, data: 'LATE' });
    await vi.waitFor(() => expect(mcp.callTool).toHaveBeenCalledWith('s-call', 'echo', {}));
    await flush();

    // CI-13: without the identity check the detached card's `<pre>` was
    // rewritten (and its button re-enabled) from a dead generation.
    expect(resultPre.textContent).toBe('Loading...');
    expect(exec.disabled).toBe(true);
    expect(resultPre.textContent).not.toContain('LATE');
  });

  it('drops the result for a re-created pane of the same session id', async () => {
    const pane = await connectedCard('s-reopen');
    const exec = pane.querySelector('.mcp-exec-btn') as HTMLButtonElement;
    const call = defer();
    mcp.callTool.mockReturnValue(call.promise);
    exec.click();

    destroyInspectorPane('s-reopen');
    createInspectorPane('s-reopen');
    const fresh = getInspectorInstance('s-reopen')!.element;
    document.body.appendChild(fresh);

    call.resolve({ success: true, data: 'LATE' });
    await flush();

    expect(fresh.querySelector('.mcp-result')).toBeNull();
    expect(pane.querySelector('.mcp-result')!.textContent).toBe('Loading...');
  });
});

// --- branch sweep: input, error, empty and lifecycle paths -------------------

function paneFor(sessionId: string): HTMLElement {
  createInspectorPane(sessionId);
  const pane = getInspectorInstance(sessionId)!.element;
  document.body.appendChild(pane);
  return pane;
}

async function connectWith(
  sessionId: string,
  lists: { tools?: unknown[]; resources?: unknown[]; prompts?: unknown[] },
  activeTab: 'tools' | 'resources' | 'prompts' = 'tools',
): Promise<HTMLElement> {
  const pane = paneFor(sessionId);
  mcp.listTools.mockResolvedValue({ success: true, data: lists.tools ?? [] });
  mcp.listResources.mockResolvedValue({ success: true, data: lists.resources ?? [] });
  mcp.listPrompts.mockResolvedValue({ success: true, data: lists.prompts ?? [] });
  (pane.querySelector('.mcp-url-input') as HTMLInputElement).value = 'http://localhost:3000/mcp';
  (pane.querySelector('.mcp-connect-btn') as HTMLButtonElement).click();
  await vi.waitFor(() => expect(getInspectorInstance(sessionId)?.connected).toBe(true));
  if (activeTab !== 'tools') tab(pane, activeTab).click();
  return pane;
}

function tab(pane: HTMLElement, name: string): HTMLElement {
  return pane.querySelector(`.mcp-nav-tab[data-tab="${name}"]`) as HTMLElement;
}

describe('mcp-inspector input and status paths', () => {
  it('an empty URL never reaches main', () => {
    const pane = paneFor('m-empty-url');
    (pane.querySelector('.mcp-url-input') as HTMLInputElement).value = '   ';
    (pane.querySelector('.mcp-connect-btn') as HTMLButtonElement).click();
    expect(mcp.connect).not.toHaveBeenCalled();
    expect((pane.querySelector('.mcp-connect-btn') as HTMLButtonElement).disabled).toBe(false);
  });

  it('Enter in the URL input connects, and does nothing once connected', async () => {
    const pane = paneFor('m-enter');
    const input = pane.querySelector('.mcp-url-input') as HTMLInputElement;
    input.value = 'http://localhost:3000/mcp';
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true }));
    expect(mcp.connect).not.toHaveBeenCalled();

    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await vi.waitFor(() => expect(mcp.connect).toHaveBeenCalledWith('m-enter', 'http://localhost:3000/mcp'));

    // Connected: Enter must not fire another connect.
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(mcp.connect).toHaveBeenCalledTimes(1);
  });

  it('clicking Connect while connected disconnects and resets the pane', async () => {
    const pane = await connectWith('m-toggle', { tools: [{ name: 'echo' }] });
    expect(pane.querySelectorAll('.mcp-card')).toHaveLength(1);

    (pane.querySelector('.mcp-connect-btn') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(mcp.disconnect).toHaveBeenCalledWith('m-toggle'));

    expect(getInspectorInstance('m-toggle')?.connected).toBe(false);
    expect((pane.querySelector('.mcp-url-input') as HTMLInputElement).disabled).toBe(false);
    expect(pane.querySelector('.mcp-inspector-content')!.textContent).toContain('Disconnected');
    expect(Array.from(pane.querySelectorAll('.mcp-nav-count')).map(c => c.textContent))
      .toEqual(['0', '0', '0']);
  });

  it('a failed connect renders the reported error', async () => {
    const pane = paneFor('m-fail');
    mcp.connect.mockResolvedValue({ success: false, error: 'ECONNREFUSED' });
    (pane.querySelector('.mcp-url-input') as HTMLInputElement).value = 'http://x/mcp';
    (pane.querySelector('.mcp-connect-btn') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(pane.querySelector('.mcp-error')).not.toBeNull());

    expect(pane.querySelector('.mcp-error')!.textContent).toContain('ECONNREFUSED');
    expect((pane.querySelector('.mcp-connect-btn') as HTMLButtonElement).disabled).toBe(false);
    expect((pane.querySelector('.mcp-connect-btn') as HTMLButtonElement).textContent).toBe('Connect');
  });

  it('a failed connect with no error still renders a message', async () => {
    const pane = paneFor('m-fail-bare');
    mcp.connect.mockResolvedValue({ success: false });
    (pane.querySelector('.mcp-url-input') as HTMLInputElement).value = 'http://x/mcp';
    (pane.querySelector('.mcp-connect-btn') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(pane.querySelector('.mcp-error')).not.toBeNull());
    expect(pane.querySelector('.mcp-error')!.textContent).toContain('Unknown error');
  });

  it('a disconnect landing after destroy leaves the pane alone', async () => {
    const pane = await connectWith('m-late-disconnect', { tools: [{ name: 'echo' }] });
    const d = defer();
    mcp.disconnect.mockReturnValue(d.promise);
    (pane.querySelector('.mcp-connect-btn') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(mcp.disconnect).toHaveBeenCalledWith('m-late-disconnect'));

    destroyInspectorPane('m-late-disconnect');
    d.resolve({ success: true });
    await flush();

    // The disconnected UI must not be painted into a removed pane.
    expect(pane.querySelector('.mcp-inspector-content')!.textContent).toContain('echo');
    expect((pane.querySelector('.mcp-connect-btn') as HTMLButtonElement).textContent).toBe('Disconnect');
  });

  it('a failed list call leaves that list empty', async () => {
    const pane = paneFor('m-list-fail');
    mcp.connect.mockResolvedValue({ success: true });
    mcp.listTools.mockResolvedValue({ success: false, error: 'nope' });
    mcp.listResources.mockResolvedValue({ success: false });
    mcp.listPrompts.mockResolvedValue({ success: false });
    (pane.querySelector('.mcp-url-input') as HTMLInputElement).value = 'http://x/mcp';
    (pane.querySelector('.mcp-connect-btn') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(mcp.listTools).toHaveBeenCalledWith('m-list-fail'));
    await flush();

    expect(pane.querySelector('.mcp-inspector-content')!.textContent).toBe('No tools available');
    expect(Array.from(pane.querySelectorAll('.mcp-nav-count')).map(c => c.textContent))
      .toEqual(['0', '0', '0']);
  });
});

describe('mcp-inspector tabs and empty states', () => {
  it('switching tabs while disconnected keeps the connect prompt', async () => {
    const pane = paneFor('m-tabs-idle');
    tab(pane, 'resources').click();
    expect(tab(pane, 'resources').classList.contains('active')).toBe(true);
    expect(tab(pane, 'tools').classList.contains('active')).toBe(false);
    expect(pane.querySelector('.mcp-inspector-content')!.textContent)
      .toContain('Connect to an MCP server');

    tab(pane, 'prompts').click();
    expect(pane.querySelector('.mcp-inspector-content')!.textContent)
      .toContain('Connect to an MCP server');
  });

  it('renders the empty state for every tab', async () => {
    const pane = await connectWith('m-empty-tabs', {});
    tab(pane, 'resources').click();
    expect(pane.querySelector('.mcp-empty-content')!.textContent).toBe('No resources available');
    tab(pane, 'prompts').click();
    expect(pane.querySelector('.mcp-empty-content')!.textContent).toBe('No prompts available');
    tab(pane, 'tools').click();
    expect(pane.querySelector('.mcp-empty-content')!.textContent).toBe('No tools available');
  });
});

describe('mcp-inspector tool card branches', () => {
  it('a tool with a schema builds the form and sends its values', async () => {
    const pane = await connectWith('m-tool-schema', {
      tools: [{ name: 'echo', description: 'echoes', inputSchema: { properties: { text: { type: 'string' } }, required: ['text'] } }],
    });
    const header = pane.querySelector('.mcp-card-header') as HTMLElement;
    expect(header.querySelector('.mcp-card-desc')!.textContent).toBe('echoes');

    header.click();
    const body = pane.querySelector('.mcp-card-body') as HTMLElement;
    const input = body.querySelector('input') as HTMLInputElement;
    input.value = 'hi';

    mcp.callTool.mockResolvedValue({ success: true, data: { ok: true } });
    (body.querySelector('.mcp-exec-btn') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(mcp.callTool).toHaveBeenCalledWith('m-tool-schema', 'echo', { text: 'hi' }));
    await flush();
    expect((pane.querySelector('.mcp-result') as HTMLElement).textContent).toContain('"ok": true');
    expect((body.querySelector('.mcp-exec-btn') as HTMLButtonElement).disabled).toBe(false);
  });

  it('a tool without a schema sends empty args and the card collapses', async () => {
    const pane = await connectWith('m-tool-bare', { tools: [{ name: 'ping' }] });
    const header = pane.querySelector('.mcp-card-header') as HTMLElement;
    expect(header.querySelector('.mcp-card-desc')).toBeNull();

    header.click();
    const body = pane.querySelector('.mcp-card-body') as HTMLElement;
    expect(body.querySelector('input')).toBeNull();
    expect(body.classList.contains('hidden')).toBe(false);

    mcp.callTool.mockResolvedValue({ success: false, error: 'boom' });
    (body.querySelector('.mcp-exec-btn') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(mcp.callTool).toHaveBeenCalledWith('m-tool-bare', 'ping', {}));
    await flush();
    expect((pane.querySelector('.mcp-result') as HTMLElement).textContent).toContain('boom');

    // Second click closes; a third re-opens without rebuilding the form.
    header.click();
    expect(body.classList.contains('hidden')).toBe(true);
    header.click();
    expect(body.classList.contains('hidden')).toBe(false);
    expect(body.querySelectorAll('.mcp-exec-btn')).toHaveLength(1);
  });
});

describe('mcp-inspector resource card branches', () => {
  it('reads a resource, shows its description, and renders the payload', async () => {
    const pane = await connectWith('m-res-ok', {
      resources: [{ name: 'doc', uri: 'file:///a.md', description: 'the doc' }],
    }, 'resources');
    const header = pane.querySelector('.mcp-card-header') as HTMLElement;
    expect(header.querySelector('.mcp-card-desc')!.textContent).toBe('the doc');
    expect(header.querySelector('.mcp-card-uri')!.textContent).toBe('file:///a.md');

    mcp.readResource.mockResolvedValue({ success: true, data: '# hello' });
    header.click();
    const body = pane.querySelector('.mcp-card-body') as HTMLElement;
    await vi.waitFor(() => expect(body.querySelector('.mcp-result')!.textContent).toBe('"# hello"'));

    // The body is populated, so collapsing and re-opening must not re-read.
    header.click();
    header.click();
    await flush();
    expect(mcp.readResource).toHaveBeenCalledTimes(1);
  });

  it('drops a resource read that lands after destroy', async () => {
    const pane = await connectWith('m-res-late', {
      resources: [{ name: 'doc', uri: 'file:///a.md' }],
    }, 'resources');
    const header = pane.querySelector('.mcp-card-header') as HTMLElement;
    const d = defer<string>();
    mcp.readResource.mockReturnValue(d.promise);
    header.click();
    const body = pane.querySelector('.mcp-card-body') as HTMLElement;
    expect((body.querySelector('.mcp-result') as HTMLElement).textContent).toBe('Loading...');

    destroyInspectorPane('m-res-late');
    d.resolve('LATE');
    await flush();
    expect((body.querySelector('.mcp-result') as HTMLElement).textContent).toBe('Loading...');
  });

  it('a failed resource read renders the error, and collapsing does not re-read', async () => {
    const pane = await connectWith('m-res-fail', { resources: [{ name: 'doc', uri: 'file:///a.md' }] }, 'resources');
    const header = pane.querySelector('.mcp-card-header') as HTMLElement;
    mcp.readResource.mockResolvedValue({ success: false, error: 'unreadable' });

    header.click();
    await vi.waitFor(() => expect(pane.querySelector('.mcp-result')!.textContent).toContain('unreadable'));
    // The body is populated now, so re-opening must not fire a second read.
    header.click();
    header.click();
    await flush();
    expect(mcp.readResource).toHaveBeenCalledTimes(1);
  });
});

describe('mcp-inspector prompt card branches', () => {
  it('builds argument inputs and trims away the blank ones', async () => {
    const pane = await connectWith('m-prompt', {
      prompts: [{
        name: 'review',
        description: 'review code',
        arguments: [
          { name: 'path', description: 'file path', required: true },
          { name: 'note' },
        ],
      }],
    }, 'prompts');
    const header = pane.querySelector('.mcp-card-header') as HTMLElement;
    expect(header.querySelector('.mcp-card-desc')!.textContent).toBe('review code');

    header.click();
    const body = pane.querySelector('.mcp-card-body') as HTMLElement;
    const labels = Array.from(body.querySelectorAll('label'));
    expect(labels[0].textContent).toBe('path *');
    expect(labels[0].title).toBe('file path');
    expect(labels[1].textContent).toBe('note');
    const inputs = Array.from(body.querySelectorAll('input')) as HTMLInputElement[];
    expect(inputs[0].placeholder).toBe('file path');
    inputs[0].value = ' src/a.ts ';

    mcp.getPrompt.mockResolvedValue({ success: true, data: 'ok' });
    (body.querySelector('.mcp-exec-btn') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(mcp.getPrompt).toHaveBeenCalledWith('m-prompt', 'review', { path: 'src/a.ts' }));
    await flush();
    expect((pane.querySelector('.mcp-result') as HTMLElement).textContent).toBe('"ok"');
  });

  it('a prompt with no arguments runs with none, and surfaces failures', async () => {
    const pane = await connectWith('m-prompt-bare', { prompts: [{ name: 'standup' }] }, 'prompts');
    const header = pane.querySelector('.mcp-card-header') as HTMLElement;
    expect(header.querySelector('.mcp-card-desc')).toBeNull();

    header.click();
    const body = pane.querySelector('.mcp-card-body') as HTMLElement;
    expect(body.querySelector('input')).toBeNull();

    mcp.getPrompt.mockResolvedValue({ success: false, error: 'no such prompt' });
    (body.querySelector('.mcp-exec-btn') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(mcp.getPrompt).toHaveBeenCalledWith('m-prompt-bare', 'standup', {}));
    await flush();
    expect((pane.querySelector('.mcp-result') as HTMLElement).textContent).toContain('no such prompt');
    expect((body.querySelector('.mcp-exec-btn') as HTMLButtonElement).disabled).toBe(false);

    // Collapsing and re-opening must not rebuild the buttons.
    header.click();
    header.click();
    expect(body.querySelectorAll('.mcp-exec-btn')).toHaveLength(1);
  });
});

describe('mcp-inspector pane lookup guards', () => {
  it('every exported helper survives an unknown session id', () => {
    expect(() => destroyInspectorPane('m-unknown')).not.toThrow();
    expect(() => showInspectorPane('m-unknown', true)).not.toThrow();
    expect(() => attachInspectorToContainer('m-unknown', document.body)).not.toThrow();
    return disconnectInspector('m-unknown').then(() => expect(mcp.disconnect).not.toHaveBeenCalled());
  });

  it('show/attach only touch a live pane', async () => {
    const pane = await connectWith('m-show', {});
    hideAllInspectorPanes();
    expect(pane.classList.contains('hidden')).toBe(true);

    showInspectorPane('m-show', true);
    expect(pane.classList.contains('hidden')).toBe(false);
    expect(pane.classList.contains('split')).toBe(true);
    showInspectorPane('m-show', false);
    expect(pane.classList.contains('split')).toBe(false);

    const other = document.createElement('div');
    attachInspectorToContainer('m-show', other);
    expect(pane.parentElement).toBe(other);
    attachInspectorToContainer('m-show', other);
    expect(other.children).toHaveLength(1);
  });
});

describe('mcp-inspector prompt late result (CI-13)', () => {
  it('drops a prompt result that lands after destroy', async () => {
    const pane = await connectWith('m-prompt-late', { prompts: [{ name: 'standup' }] }, 'prompts');
    (pane.querySelector('.mcp-card-header') as HTMLElement).click();
    const body = pane.querySelector('.mcp-card-body') as HTMLElement;
    const d = defer();
    mcp.getPrompt.mockReturnValue(d.promise);

    (body.querySelector('.mcp-exec-btn') as HTMLButtonElement).click();
    expect((body.querySelector('.mcp-result') as HTMLElement).textContent).toBe('Loading...');

    destroyInspectorPane('m-prompt-late');
    d.resolve({ success: true, data: 'LATE' });
    await flush();

    expect((body.querySelector('.mcp-result') as HTMLElement).textContent).toBe('Loading...');
    expect((body.querySelector('.mcp-exec-btn') as HTMLButtonElement).disabled).toBe(true);
  });
});
