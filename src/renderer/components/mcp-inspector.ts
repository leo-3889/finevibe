import { renderSchemaForm, type JsonSchema } from './mcp-schema-form.js';
import { t } from '../i18n.js';

type NavTab = 'tools' | 'resources' | 'prompts';

interface McpInspectorInstance {
  element: HTMLElement;
  connected: boolean;
  url: string;
  activeTab: NavTab;
  toolsList: unknown[];
  resourcesList: unknown[];
  promptsList: unknown[];
  /** CI-14: the pending `doConnect`, so destroy can disconnect after it lands. */
  connectInFlight?: Promise<void>;
}

const instances = new Map<string, McpInspectorInstance>();

export function createInspectorPane(sessionId: string): void {
  if (instances.has(sessionId)) return;

  const pane = document.createElement('div');
  pane.className = 'mcp-inspector-pane hidden';
  pane.dataset.sessionId = sessionId;

  // Built with DOM APIs (textContent only) so no locale string can inject markup.
  const header = el('div', 'mcp-inspector-header');
  const urlInputEl = el('input', 'mcp-url-input');
  urlInputEl.type = 'text';
  urlInputEl.placeholder = t('mcpInspector.urlPlaceholder');
  const connectBtnEl = el('button', 'mcp-connect-btn');
  connectBtnEl.textContent = t('mcpInspector.connect');
  header.append(urlInputEl, connectBtnEl, el('span', 'mcp-status disconnected'));

  const body = el('div', 'mcp-inspector-body');
  const nav = el('div', 'mcp-inspector-nav');
  const tabs: Array<[NavTab, string]> = [
    ['tools', 'mcpInspector.tabTools'],
    ['resources', 'mcpInspector.tabResources'],
    ['prompts', 'mcpInspector.tabPrompts'],
  ];
  tabs.forEach(([tabId, labelKey], i) => {
    const btn = el('button', 'mcp-nav-tab' + (i === 0 ? ' active' : ''));
    btn.dataset.tab = tabId;
    btn.append(document.createTextNode(t(labelKey) + ' '), el('span', 'mcp-nav-count'));
    (btn.lastChild as HTMLElement).textContent = '0';
    nav.appendChild(btn);
  });

  const contentEl = el('div', 'mcp-inspector-content');
  setNotice(contentEl, 'mcp-empty-content', t('mcpInspector.emptyPrompt'));
  body.append(nav, contentEl);
  pane.append(header, body);

  const instance: McpInspectorInstance = {
    element: pane,
    connected: false,
    url: '',
    activeTab: 'tools',
    toolsList: [],
    resourcesList: [],
    promptsList: [],
  };
  instances.set(sessionId, instance);

  // Wire events
  const urlInput = pane.querySelector('.mcp-url-input') as HTMLInputElement;
  const connectBtn = pane.querySelector('.mcp-connect-btn') as HTMLButtonElement;
  const statusDot = pane.querySelector('.mcp-status') as HTMLElement;
  const navTabs = pane.querySelectorAll('.mcp-nav-tab');
  const content = pane.querySelector('.mcp-inspector-content') as HTMLElement;

  connectBtn.addEventListener('click', async () => {
    if (instance.connected) {
      await doDisconnect(sessionId, instance, connectBtn, statusDot, content);
    } else {
      const url = urlInput.value.trim();
      if (!url) return;
      // CI-14: keep the pending connect reachable from destroyInspectorPane —
      // main keys its transport by sessionId, so the disconnect fired there
      // arrives first and this connect would re-create it with no owner left.
      const connecting = doConnect(sessionId, url, instance, connectBtn, statusDot, urlInput, content);
      instance.connectInFlight = connecting;
      try {
        await connecting;
      } finally {
        if (instance.connectInFlight === connecting) instance.connectInFlight = undefined;
      }
    }
  });

  urlInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !instance.connected) {
      connectBtn.click();
    }
  });

  for (const tab of navTabs) {
    tab.addEventListener('click', () => {
      instance.activeTab = (tab as HTMLElement).dataset.tab as NavTab;
      navTabs.forEach(el => el.classList.remove('active'));
      tab.classList.add('active');
      renderContent(sessionId, instance, content);
    });
  }
}

async function doConnect(
  sessionId: string,
  url: string,
  instance: McpInspectorInstance,
  btn: HTMLButtonElement,
  dot: HTMLElement,
  urlInput: HTMLInputElement,
  content: HTMLElement,
): Promise<void> {
  btn.disabled = true;
  btn.textContent = t('mcpInspector.connecting');
  dot.className = 'mcp-status connecting';

  const result = await window.finevibe.mcp.connect(sessionId, url);
  if (instances.get(sessionId) !== instance) return;
  if (result.success) {
    instance.connected = true;
    instance.url = url;
    btn.textContent = t('mcpInspector.disconnect');
    dot.className = 'mcp-status connected';
    urlInput.disabled = true;
    await refreshLists(sessionId, instance, content);
    // The pane can be destroyed while the lists load: its button is gone.
    if (instances.get(sessionId) !== instance) return;
  } else {
    dot.className = 'mcp-status disconnected';
    btn.textContent = t('mcpInspector.connect');
    const errorText = result.error || t('mcpInspector.unknownError');
    setNotice(content, 'mcp-error', t('mcpInspector.connectionFailed', { error: errorText }));
  }
  btn.disabled = false;
}

async function doDisconnect(
  sessionId: string,
  instance: McpInspectorInstance,
  btn: HTMLButtonElement,
  dot: HTMLElement,
  content: HTMLElement,
): Promise<void> {
  await window.finevibe.mcp.disconnect(sessionId);
  if (instances.get(sessionId) !== instance) return;
  instance.connected = false;
  instance.toolsList = [];
  instance.resourcesList = [];
  instance.promptsList = [];
  btn.textContent = t('mcpInspector.connect');
  dot.className = 'mcp-status disconnected';
  const urlInput = instance.element.querySelector('.mcp-url-input') as HTMLInputElement;
  urlInput.disabled = false;
  updateCounts(instance);
  setNotice(content, 'mcp-empty-content', t('mcpInspector.disconnected'));
}

/** Tiny element factory: class assignment only, text via textContent by callers. */
function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  return node;
}

/** Swap a container's contents for a single notice div (no innerHTML, no XSS). */
function setNotice(container: HTMLElement, className: string, text: string): void {
  const div = document.createElement('div');
  div.className = className;
  div.textContent = text;
  container.replaceChildren(div);
}

async function refreshLists(sessionId: string, instance: McpInspectorInstance, content: HTMLElement): Promise<void> {
  const [tools, resources, prompts] = await Promise.all([
    window.finevibe.mcp.listTools(sessionId),
    window.finevibe.mcp.listResources(sessionId),
    window.finevibe.mcp.listPrompts(sessionId),
  ]);
  // A pane destroyed mid-flight must not be written into (dead DOM, dead counts).
  if (instances.get(sessionId) !== instance) return;
  instance.toolsList = tools.success ? (tools.data as unknown[]) : [];
  instance.resourcesList = resources.success ? (resources.data as unknown[]) : [];
  instance.promptsList = prompts.success ? (prompts.data as unknown[]) : [];

  updateCounts(instance);
  renderContent(sessionId, instance, content);
}

function updateCounts(instance: McpInspectorInstance): void {
  const counts = instance.element.querySelectorAll('.mcp-nav-count');
  counts[0].textContent = String(instance.toolsList.length);
  counts[1].textContent = String(instance.resourcesList.length);
  counts[2].textContent = String(instance.promptsList.length);
}

function renderContent(sessionId: string, instance: McpInspectorInstance, content: HTMLElement): void {
  content.replaceChildren();

  if (!instance.connected) {
    setNotice(content, 'mcp-empty-content', t('mcpInspector.emptyPrompt'));
    return;
  }

  switch (instance.activeTab) {
    case 'tools':
      renderToolsList(sessionId, instance, instance.toolsList, content);
      break;
    case 'resources':
      renderResourcesList(sessionId, instance, instance.resourcesList, content);
      break;
    case 'prompts':
      renderPromptsList(sessionId, instance, instance.promptsList, content);
      break;
  }
}

function renderToolsList(sessionId: string, instance: McpInspectorInstance, tools: unknown[], container: HTMLElement): void {
  if (tools.length === 0) {
    setNotice(container, 'mcp-empty-content', t('mcpInspector.noTools'));
    return;
  }

  for (const tool of tools as Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }>) {
    const card = document.createElement('div');
    card.className = 'mcp-card';

    const header = document.createElement('div');
    header.className = 'mcp-card-header';
    const nameSpan = el('span', 'mcp-card-name');
    nameSpan.textContent = tool.name;
    header.appendChild(nameSpan);
    if (tool.description) {
      const descSpan = el('span', 'mcp-card-desc');
      descSpan.textContent = tool.description;
      header.appendChild(descSpan);
    }

    const body = document.createElement('div');
    body.className = 'mcp-card-body hidden';

    let formRef: { getValues: () => Record<string, unknown> } | null = null;

    header.addEventListener('click', () => {
      const isOpen = !body.classList.contains('hidden');
      body.classList.toggle('hidden');
      if (!isOpen && body.children.length === 0) {
        // Build form
        if (tool.inputSchema && (tool.inputSchema as Record<string, unknown>).properties) {
          // SAFETY: MCP tool schemas are opaque JSON; renderSchemaForm only reads properties/required.
          const { element, getValues } = renderSchemaForm(tool.inputSchema as unknown as JsonSchema);
          formRef = { getValues };
          body.appendChild(element);
        }

        const execBtn = document.createElement('button');
        execBtn.className = 'mcp-exec-btn';
        execBtn.textContent = t('mcpInspector.execute');

        const resultPre = document.createElement('pre');
        resultPre.className = 'mcp-result hidden';

        execBtn.addEventListener('click', async () => {
          execBtn.disabled = true;
          execBtn.textContent = t('mcpInspector.executing');
          resultPre.classList.remove('hidden');
          resultPre.textContent = t('mcpInspector.loading');

          const args = formRef ? formRef.getValues() : {};
          const res = await window.finevibe.mcp.callTool(sessionId, tool.name, args);
          // CI-13: the pane can be destroyed — and the same session re-opened
          // with a fresh instance and fresh cards — while the call runs; this
          // result belongs to the detached card, not the live one.
          if (instances.get(sessionId) !== instance) return;
          resultPre.textContent = JSON.stringify(res.success ? res.data : { error: res.error }, null, 2);
          execBtn.disabled = false;
          execBtn.textContent = t('mcpInspector.execute');
        });

        body.appendChild(execBtn);
        body.appendChild(resultPre);
      }
    });

    card.appendChild(header);
    card.appendChild(body);
    container.appendChild(card);
  }
}

function renderResourcesList(sessionId: string, instance: McpInspectorInstance, resources: unknown[], container: HTMLElement): void {
  if (resources.length === 0) {
    setNotice(container, 'mcp-empty-content', t('mcpInspector.noResources'));
    return;
  }

  for (const resource of resources as Array<{ name: string; uri: string; description?: string }>) {
    const card = document.createElement('div');
    card.className = 'mcp-card';

    const header = document.createElement('div');
    header.className = 'mcp-card-header';
    const nameSpan = el('span', 'mcp-card-name');
    nameSpan.textContent = resource.name;
    const uriSpan = el('span', 'mcp-card-uri');
    uriSpan.textContent = resource.uri;
    header.append(nameSpan, uriSpan);
    if (resource.description) {
      const descSpan = el('span', 'mcp-card-desc');
      descSpan.textContent = resource.description;
      header.appendChild(descSpan);
    }

    const body = document.createElement('div');
    body.className = 'mcp-card-body hidden';

    header.addEventListener('click', async () => {
      const isOpen = !body.classList.contains('hidden');
      body.classList.toggle('hidden');
      if (!isOpen && body.children.length === 0) {
        const resultPre = document.createElement('pre');
        resultPre.className = 'mcp-result';
        resultPre.textContent = t('mcpInspector.loading');
        body.appendChild(resultPre);

        const res = await window.finevibe.mcp.readResource(sessionId, resource.uri);
        // CI-13: see the tool card — a read landing after destroy (or after a
        // re-open replaced the instance) is dropped with its detached `<pre>`.
        if (instances.get(sessionId) !== instance) return;
        resultPre.textContent = JSON.stringify(res.success ? res.data : { error: res.error }, null, 2);
      }
    });

    card.appendChild(header);
    card.appendChild(body);
    container.appendChild(card);
  }
}

function renderPromptsList(sessionId: string, instance: McpInspectorInstance, prompts: unknown[], container: HTMLElement): void {
  if (prompts.length === 0) {
    setNotice(container, 'mcp-empty-content', t('mcpInspector.noPrompts'));
    return;
  }

  for (const prompt of prompts as Array<{ name: string; description?: string; arguments?: Array<{ name: string; description?: string; required?: boolean }> }>) {
    const card = document.createElement('div');
    card.className = 'mcp-card';

    const header = document.createElement('div');
    header.className = 'mcp-card-header';
    const nameSpan = el('span', 'mcp-card-name');
    nameSpan.textContent = prompt.name;
    header.appendChild(nameSpan);
    if (prompt.description) {
      const descSpan = el('span', 'mcp-card-desc');
      descSpan.textContent = prompt.description;
      header.appendChild(descSpan);
    }

    const body = document.createElement('div');
    body.className = 'mcp-card-body hidden';

    let argInputs: Map<string, HTMLInputElement> | null = null;

    header.addEventListener('click', () => {
      const isOpen = !body.classList.contains('hidden');
      body.classList.toggle('hidden');
      if (!isOpen && body.children.length === 0) {
        // Build argument inputs
        if (prompt.arguments && prompt.arguments.length > 0) {
          argInputs = new Map();
          const form = document.createElement('div');
          form.className = 'mcp-schema-form';
          for (const arg of prompt.arguments) {
            const field = document.createElement('div');
            field.className = 'mcp-form-field';
            const label = document.createElement('label');
            label.textContent = arg.name + (arg.required ? ' *' : '');
            if (arg.description) label.title = arg.description;
            field.appendChild(label);
            const input = document.createElement('input');
            input.type = 'text';
            input.className = 'mcp-form-input';
            if (arg.description) input.placeholder = arg.description;
            field.appendChild(input);
            form.appendChild(field);
            argInputs.set(arg.name, input);
          }
          body.appendChild(form);
        }

        const execBtn = document.createElement('button');
        execBtn.className = 'mcp-exec-btn';
        execBtn.textContent = t('mcpInspector.run');

        const resultPre = document.createElement('pre');
        resultPre.className = 'mcp-result hidden';

        execBtn.addEventListener('click', async () => {
          execBtn.disabled = true;
          execBtn.textContent = t('mcpInspector.running');
          resultPre.classList.remove('hidden');
          resultPre.textContent = t('mcpInspector.loading');

          const args: Record<string, string> = {};
          if (argInputs) {
            for (const [name, input] of argInputs) {
              if (input.value.trim()) args[name] = input.value.trim();
            }
          }
          const res = await window.finevibe.mcp.getPrompt(sessionId, prompt.name, args);
          // CI-13: see the tool card.
          if (instances.get(sessionId) !== instance) return;
          resultPre.textContent = JSON.stringify(res.success ? res.data : { error: res.error }, null, 2);
          execBtn.disabled = false;
          execBtn.textContent = t('mcpInspector.run');
        });

        body.appendChild(execBtn);
        body.appendChild(resultPre);
      }
    });

    card.appendChild(header);
    card.appendChild(body);
    container.appendChild(card);
  }
}

export function destroyInspectorPane(sessionId: string): void {
  const instance = instances.get(sessionId);
  if (!instance) return;
  instances.delete(sessionId);
  instance.element.remove();
  // Request teardown even while a connect is still pending.
  void window.finevibe.mcp.disconnect(sessionId);
  // CI-14: a connect that is already in flight lands AFTER that disconnect and
  // re-creates main's transport under this sessionId, with no pane left to own
  // it — so run one more disconnect once the pending connect settles. Main
  // rejecting a connect for a session it already tore down (the tombstone) is
  // the durable half of this fix.
  if (instance.connectInFlight) {
    void instance.connectInFlight
      .catch(() => {})
      .then(() => window.finevibe.mcp.disconnect(sessionId))
      .catch(() => {});
  }
}

export function showInspectorPane(sessionId: string, split: boolean): void {
  const instance = instances.get(sessionId);
  if (!instance) return;
  instance.element.classList.remove('hidden');
  if (split) {
    instance.element.classList.add('split');
  } else {
    instance.element.classList.remove('split');
  }
}

export function hideAllInspectorPanes(): void {
  for (const instance of instances.values()) {
    instance.element.classList.add('hidden');
  }
}

export function attachInspectorToContainer(sessionId: string, container: HTMLElement): void {
  const instance = instances.get(sessionId);
  if (!instance) return;
  if (instance.element.parentElement !== container) {
    container.appendChild(instance.element);
  }
}

export function getInspectorInstance(sessionId: string): McpInspectorInstance | undefined {
  return instances.get(sessionId);
}

export async function disconnectInspector(sessionId: string): Promise<void> {
  const instance = instances.get(sessionId);
  if (!instance) return;
  // Request teardown even while a connect is still pending.
  await window.finevibe.mcp.disconnect(sessionId);
  instance.connected = false;
}
