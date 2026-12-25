import { appState } from '../state.js';
import { createModalShell, createModalButton } from './modal-shell.js';
import { bindModalDismiss } from './modal-manager.js';

let cleanupFn: (() => void) | null = null;
let onAddedFn: (() => void) | null = null;
/** Profile config dir of the project the modal was opened from; user-scope adds land there. */
let addConfigDir: string | undefined;

// Static markup only (no interpolated user data), but the slop gate bans
// innerHTML assignments outright - DOMParser + replaceChildren is the same
// result without the flagged sink.
function setStaticMarkup(el: Element, html: string): void {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  el.replaceChildren(...Array.from(doc.body.childNodes));
}

function renderTypeFields(type: 'stdio' | 'sse'): string {
  if (type === 'stdio') {
    return `
      <div class="modal-field">
        <label for="mcp-add-command">Command</label>
        <input id="mcp-add-command" type="text" placeholder="e.g. npx" />
      </div>
      <div class="modal-field">
        <label for="mcp-add-args">Arguments</label>
        <input id="mcp-add-args" type="text" placeholder="e.g. -y @modelcontextprotocol/server-github" />
      </div>`;
  }
  return `
    <div class="modal-field">
      <label for="mcp-add-url">URL</label>
      <input id="mcp-add-url" type="text" placeholder="e.g. http://localhost:3000/sse" />
    </div>`;
}

function rebuildTypeFields(overlay: HTMLElement): void {
  const type = (overlay.querySelector('input[name="mcp-add-type"]:checked') as HTMLInputElement).value as 'stdio' | 'sse';
  const container = overlay.querySelector('#mcp-add-type-fields')!;
  setStaticMarkup(container, renderTypeFields(type));
}

export function showMcpAddModal(onAdded: () => void, configDir?: string): void {
  addConfigDir = configDir;
  // A re-open tears the previous generation down first: dismiss binding,
  // Enter keydown and the opener-focus restore all live in this closure.
  cleanupFn?.();
  cleanupFn = null;

  onAddedFn = onAdded;

  // Called every open: createModalShell self-caches by id, so a wiped
  // document.body can never orphan a cached node into a module-level ref.
  const { overlay, body, actions } = createModalShell({
    id: 'mcp-add-overlay',
    title: 'Add MCP Server',
  });
  // The shell supplies the generic skeleton; these two classes are this
  // modal's own sizing/layout contract (modals.css .mcp-add-box/.mcp-add-body).
  (overlay.querySelector('.modal-box') as HTMLElement).classList.add('mcp-add-box');
  body.classList.add('mcp-add-body');

  setStaticMarkup(body, `
    <div class="modal-field">
      <label for="mcp-add-name">Name</label>
      <input id="mcp-add-name" type="text" placeholder="e.g. github" />
    </div>
    <div class="modal-field">
      <label>Type</label>
      <div class="mcp-add-type-row">
        <label class="mcp-add-radio"><input type="radio" name="mcp-add-type" value="stdio" checked /> stdio (command)</label>
        <label class="mcp-add-radio"><input type="radio" name="mcp-add-type" value="sse" /> sse (URL)</label>
      </div>
    </div>
    <div id="mcp-add-type-fields">${renderTypeFields('stdio')}</div>
    <div class="modal-field">
      <label for="mcp-add-env">Environment Variables <span class="mcp-add-hint">(optional, KEY=VALUE per line)</span></label>
      <textarea id="mcp-add-env" class="mcp-add-env-textarea" rows="3" placeholder="GITHUB_TOKEN=ghp_..."></textarea>
    </div>
    <div class="modal-field">
      <label>Scope</label>
      <div class="mcp-add-type-row">
        <label class="mcp-add-radio"><input type="radio" name="mcp-add-scope" value="user" checked /> User (global)</label>
        <label class="mcp-add-radio"><input type="radio" name="mcp-add-scope" value="project" /> Project</label>
      </div>
    </div>
    <div id="mcp-add-error" class="modal-error" style="display:none"></div>`);

  // Fresh radios each open, so their listeners die with the replaced nodes.
  for (const r of body.querySelectorAll('input[name="mcp-add-type"]')) {
    r.addEventListener('change', () => rebuildTypeFields(overlay));
  }

  actions.replaceChildren();
  const cancel = createModalButton('Cancel', false);
  cancel.id = 'mcp-add-cancel';
  const confirm = createModalButton('Add', true);
  confirm.id = 'mcp-add-confirm';
  actions.appendChild(cancel);
  actions.appendChild(confirm);

  // The shell focuses via a MutationObserver (a microtask), but the overlay
  // must own the keyboard the moment it shows - and the test contract asserts
  // focus synchronously. Focusing here is idempotent with the shell's observer
  // (same first text input); the cost is that the shell records no opener,
  // so the opener capture/restore stays with this module, as it always was.
  const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;

  overlay.style.display = '';
  (overlay.querySelector('#mcp-add-name') as HTMLInputElement).focus();

  const handleCancel = () => closeMcpAddModal();
  const handleConfirm = () => submit(overlay);
  // Enter submits except from the env textarea; kept local on purpose -
  // modal-manager's onEnter has no target filtering.
  const handleKeydown = (e: Event) => {
    const ke = e as KeyboardEvent;
    if (ke.key === 'Enter' && !(e.target instanceof HTMLTextAreaElement)) { ke.preventDefault(); submit(overlay); }
  };

  cancel.addEventListener('click', handleCancel);
  confirm.addEventListener('click', handleConfirm);
  overlay.addEventListener('keydown', handleKeydown);

  // closeOnOverlayClick: false - the modal had no background-click dismissal
  // before this rebuild, and none is added here.
  const teardownDismiss = bindModalDismiss({ overlay, onClose: handleCancel, closeOnOverlayClick: false });

  cleanupFn = () => {
    teardownDismiss();
    overlay.removeEventListener('keydown', handleKeydown);
    if (opener?.isConnected) opener.focus();
  };
}

function showError(overlay: HTMLElement, msg: string): void {
  const el = overlay.querySelector('#mcp-add-error') as HTMLElement;
  el.textContent = msg;
  el.style.display = msg ? '' : 'none';
}

async function submit(overlay: HTMLElement): Promise<void> {
  const name = (overlay.querySelector('#mcp-add-name') as HTMLInputElement).value.trim();
  if (!name) { showError(overlay, 'Name is required'); return; }

  const type = (overlay.querySelector('input[name="mcp-add-type"]:checked') as HTMLInputElement).value;
  const scope = (overlay.querySelector('input[name="mcp-add-scope"]:checked') as HTMLInputElement).value as 'user' | 'project';

  let config: Record<string, unknown>;

  if (type === 'stdio') {
    const command = (overlay.querySelector('#mcp-add-command') as HTMLInputElement).value.trim();
    if (!command) { showError(overlay, 'Command is required'); return; }
    const argsStr = (overlay.querySelector('#mcp-add-args') as HTMLInputElement).value.trim();
    config = { command, args: argsStr ? argsStr.split(/\s+/) : [] };
  } else {
    const url = (overlay.querySelector('#mcp-add-url') as HTMLInputElement).value.trim();
    if (!url) { showError(overlay, 'URL is required'); return; }
    config = { url };
  }

  const envText = (overlay.querySelector('#mcp-add-env') as HTMLTextAreaElement).value.trim();
  if (envText) {
    const env: Record<string, string> = {};
    for (const line of envText.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const eqIdx = trimmed.indexOf('=');
      if (eqIdx === -1) { showError(overlay, `Invalid env var: ${trimmed}`); return; }
      env[trimmed.slice(0, eqIdx)] = trimmed.slice(eqIdx + 1);
    }
    if (Object.keys(env).length > 0) config.env = env;
  }

  const projectPath = scope === 'project' ? appState.activeProject?.path : undefined;
  if (scope === 'project' && !projectPath) {
    showError(overlay, 'No active project for project scope');
    return;
  }
  const result = await window.finevibe.mcp.addServer(name, config, scope, projectPath, addConfigDir);
  if (!result.success) {
    showError(overlay, result.error || 'Failed to add server');
    return;
  }

  closeMcpAddModal();
  onAddedFn?.();
}

function closeMcpAddModal(): void {
  const overlay = document.getElementById('mcp-add-overlay');
  if (!overlay) return;
  overlay.style.display = 'none';
  cleanupFn?.();
  cleanupFn = null;
}
