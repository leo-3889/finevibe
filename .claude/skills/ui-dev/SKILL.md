---
name: ui-dev
description: This skill MUST be used whenever the task involves UI development, renderer code changes, adding or modifying components, creating modals or dialogs, working with CSS styles, building new UI features, or touching any file in src/renderer/. Use this skill when the user asks to "add a button", "create a modal", "add a dropdown", "update the sidebar", "style a component", "add a new UI feature", or any renderer/frontend work.
---

# UI Development Guide

This project uses **vanilla TypeScript DOM manipulation** — no framework. All UI lives in `src/renderer/`. Follow the patterns and reuse the components documented below.

## Custom Dropdown / Select

**Never use native `<select>`.** Always use the custom select component:

```typescript
import { createCustomSelect } from './components/custom-select';

const select = createCustomSelect('my-select', [
  { value: 'a', label: 'Option A' },
  { value: 'b', label: 'Option B' },
  { value: 'c', label: 'Disabled', disabled: true },
], 'a'); // default value

// select.getValue() — get current value
// select.setValue(v) — set value (no-op if v absent/disabled)
// select.setOptions(newOptions, value?) — replace the option list in place
//   (same element + hidden input id); `value` is kept when it exists in the
//   new list, else the first enabled option is selected. Use to re-scope a
//   select when a related field changes (e.g. profiles by coding tool).
// select.destroy() — cleanup
```

- **File**: `src/renderer/components/custom-select.ts`
- **CSS classes**: `.custom-select`, `.custom-select-trigger`, `.custom-select-dropdown`, `.custom-select-item`
- Supports keyboard navigation (Arrow keys, Enter, Escape, Tab)

## Modals

Use `showModal()` for generic modals with form fields:

```typescript
import { showModal, closeModal, setModalError, showConfirmDialog } from './components/modal';

showModal('My Title', [
  { id: 'name', label: 'Name', type: 'text', placeholder: 'Enter name' },
  { id: 'option', label: 'Option', type: 'select', options: [...] },
  { id: 'notes', label: 'Notes', type: 'textarea', rows: 4 },
  { id: 'enabled', label: 'Enable feature', type: 'checkbox' },
], (values) => {
  // values is Record<string, string>
  if (!values.name) {
    setModalError('name', 'Name is required');
    return;
  }
  // ... handle confirm
  closeModal();
}, { confirmLabel: 'Create' });   // optional ModalOptions - default "Create" (DEFAULT_CONFIRM_LABEL, modal.ts)
```

- **File**: `src/renderer/components/modal.ts` (shared `#modal-overlay`, one instance)
- Exports: `showModal()`, `showConfirmDialog()`, `showConfirmModal()`, `showPropertiesDialog()`, `closeModal()`, `setModalError()`, `registerModalCleanup()` (`showConfirmModal` is the destructive variant: default label `Delete`, styled with `--accent` by default - it styles when `options?.danger !== false`, so only `danger: false` opts out)
- Field types (`FieldDef`, `modal.ts:4-22`): `text`, `textarea` (honors `rows`), `checkbox`, `select`. Common fields: `placeholder`, `defaultValue`, `maxLength`, `options` (`{value,label,disabled?}`), `buttonLabel` + `onButtonClick(input)` (inline button, e.g. "Browse"), `onChange(checked)` for checkboxes, `onSelectChange(value)` and `onSelectCreated(select)` for selects (the latter lets you re-scope options through `CustomSelectInstance.setOptions`). `secret: true` on a `text` field masks it (`type=password`, `autocomplete=new-password`, spellcheck off) and ignores `defaultValue` — secrets are write-only from modals, never prefilled.
- `showConfirmDialog(title, message, { confirmLabel?, cancelLabel?, onConfirm })` — **use this for any yes/no**, never hand-build a two-button overlay.
- `showPropertiesDialog(...)` — key/value property sheet.
- `registerModalCleanup(fn)` — run teardown (destroy a custom select, clear a timer) when the modal closes; use it for anything injected outside the standard `FieldDef` flow.
- Keyboard: Enter to confirm, Escape to cancel. Dismissal routes through the modal manager (`components/modal-manager.ts`: `pushModal(entry)` returns an unregister fn; ESC reaches only the top-of-stack entry, and `canEscape()` can decline dismissal while still consuming the key; `modalStackDepth()` exposes depth).
- `closeModal()` restores focus to the element that was focused when the modal opened (only if it is still connected and not `body`) — don't re-implement focus juggling.

For specialized modals (complex layout, multi-pane, unique behavior), create a dedicated file in `src/renderer/components/` following an existing one: `preferences-modal.ts`, `chrome-import-modal.ts`, `mcp-add-modal.ts`, `statusline-conflict-modal.ts`, `vibeyard-import.ts`, `board/board-task-modal.ts`.

### Custom-layout dialogs: `modal-shell`

When you need your own overlay (not the shared `#modal-overlay`), build it on `createModalShell` and wire dismissal — do not hand-roll the overlay markup, ESC stack, focus trap, or focus restore:

```typescript
import { createModalShell, createModalButton } from './components/modal-shell';
import { bindModalDismiss } from './components/modal-manager';

const { overlay, titleEl, body, actions } = createModalShell({ id: 'my-overlay', title: 'Title', wide: true });
const close = bindModalDismiss({ overlay, onClose: () => hide(), canEscape: () => !recorderActive });
const okBtn = createModalButton('OK', true);   // primary=true → .btn-primary
// … on close: overlay.style.display = 'none'; close();   // teardown unregisters ESC + click
```

- **File**: `src/renderer/components/modal-shell.ts` — `createModalShell({id, title, wide?})` caches the overlay by `id` (re-open reuses the node), attaches a focus trap, focuses the first text input, and restores focus to the opener on hide.
- **Consumer caches**: if you also cache the returned shell across opens, guard with `overlay.isConnected` and re-create when it is `false` — anything that wipes `document.body` (test teardown) orphans the cached node and every later open paints into detached DOM with no error.
- **Shortcuts contract** (`docs/ui-conventions.md`): app shortcuts are suppressed while the shared `#modal-overlay` **or any visible `.modal-overlay` root** is open. A new overlay in that family must focus a text input on open, or shortcuts stay live behind it. Zoom + Help are the deliberate pass-through exceptions.

## Alert Banners

For in-context alerts shown above the terminal:

```typescript
import { showAlertBanner, removeAlertBanner } from './components/alert-banner';

showAlertBanner({
  icon: '⚠️',
  message: 'Something happened',
  ctaLabel: 'Fix it',
  onCta: () => { /* handle action */ },
  dismissLabel: 'Dismiss',
  onDismiss: () => { removeAlertBanner(); },
});
```

- **File**: `src/renderer/components/alert-banner.ts`
- **CSS classes**: `.insight-alert`, `.insight-alert-icon`, `.insight-alert-message`, `.insight-alert-cta`, `.insight-alert-dismiss`
- Use `.insight-alert-info` variant for informational (blue) alerts

## Buttons

Use existing CSS classes — do not create new button styles:

| Class | Use for |
|-------|---------|
| `.btn-primary` | **Canonical primary/CTA button** (accent fill, `--accent-dim` hover, `--radius-md`). Use for every solid-accent action. Defined in `base.css`. |
| `.btn-secondary` | **Canonical secondary button** (bordered, neutral `--bg-primary` fill, `--bg-hover` hover, same `--radius-md` + size as primary, normal weight). Use for Cancel and every neutral action. Add `.danger` for destructive (red). Defined in `base.css`. |
| `.btn-sm` / `.btn-xs` | Compact size modifiers — pair with `.btn-primary` **or** `.btn-secondary`. `btn-sm` for dense card/toolbar rows; `btn-xs` for tight github rows. Single-class so a context's geometry class still wins. |
| `.icon-btn` | Small 26×26px icon buttons (tab bar, sidebar actions) |
| `.modal-field-btn` | Inline button next to a modal field (e.g., "Browse") |
| `.config-section-add-btn` | Add button in config sections |

A modal footer is `.btn-secondary` (Cancel) next to `.btn-primary` (Confirm) — they share size and corner radius so the pair lines up.

For split buttons (main + chevron), add `.btn-primary`/`.btn-secondary` plus the context's geometry-only class (e.g. `.widget-github-fix-main`, `.team-card-chat-dropdown`) which is defined later in source order so it correctly overrides the corner-radius/padding without redefining the fill. The same applies to structural-only classes kept on consolidated buttons (`.team-card-btn`, `.widget-team-card-btn`, `.project-tab-toolbar-btn` for its `.active` state, `.share-btn` for its `.hidden` toggle).

## Badges

| Class | Use for |
|-------|---------|
| `.scope-badge.user` / `.scope-badge.project` | Scope indicators |
| `.readiness-badge` | Status badges |
| `.git-file-badge` | Git status letter indicators |
| `.file-viewer-area-badge` | Git area badges (staged, working, etc.) |

## CSS Theming

**Never hardcode colors — and never copy a hex out of this file.** The palette lives in `src/renderer/styles/base.css`, in three blocks: `:root` (defaults), `[data-theme="dark"]`, and `[data-theme="light"]`. Read that file for the current values; anything quoted here goes stale the first time the palette moves (this block long ago kept advertising the pre-"Studio" coral `#e94560` and pure-black surfaces after the iris accent and cool-slate surfaces had shipped).

The variable families: surfaces `--bg-primary/secondary/tertiary/hover`, text `--text-primary/secondary/muted`, accent `--accent` / `--accent-dim` / `--accent-soft` / `--accent-fg` (fg = text on an accent fill), borders `--border` / `--border-subtle` / `--border-strong`, radii `--radius-sm/md/lg`, fonts `--font-ui` / `--font-mono`, tab-group palette `--tab-group-1..6`.

Semantic states are variables as well — `--status-working` (= `--accent`, the pulse state), `--status-waiting`, `--status-input`, `--status-completed`, `--bookmark`, `--color-warning`, `--color-critical`; idle/neutral text is `--text-muted`. A state with no variable is a request to add one to **all three** blocks, not a licence to hardcode.

## Styling Conventions

- **Class naming**: `.component-child` pattern (e.g., `.modal-field`, `.tab-status`)
- **State modifiers**: `.active`, `.disabled`, `.hidden`, `.focused` (e.g., `.tab-item.active`)
- **Border radius**: use the tokens - `--radius-sm` (7px), `--radius-md` (10px: the button and card default), `--radius-lg` (13px); `50%` for circular. A hardcoded px radius is legacy, not the standard.
- **Transitions**: `0.15s` for hover/focus states
- **Font**: System sans-serif for UI, monospace (`JetBrains Mono`, `Fira Code`, etc.) for code/terminal
- **Font sizes**: 13px base; 9-13px for dense UI, up to 18px for headings. Large surfaces go higher still - measure before quoting a range.
- **Scrollbars**: Use webkit custom scrollbar (6px width, `var(--border)` thumb, 3px radius)

## Component Architecture Patterns

### Factory functions
Components use factory functions that return an instance object:

```typescript
export function createMyComponent(id: string, options: Options): MyComponentInstance {
  const el = document.createElement('div');
  // ... build DOM ...
  return {
    element: el,
    getValue() { /* ... */ },
    destroy() { /* cleanup listeners, remove DOM */ },
  };
}
```

### State subscriptions
Use `appState` event emitter for reactive updates:

```typescript
import { appState } from '../state';
// The payload is an object and every field is optional, so tolerate a missing one
// (the real consumer `board-session-sync.ts` reads `data?.kind`).
appState.on('session-changed', (data) => { /* data?.kind, data?.sessionId, data?.deferRender */ });
```

### Cleanup
Always provide a `destroy()` method that removes event listeners and DOM nodes. This prevents memory leaks when sessions/tabs are closed.

### DOM creation
- Prefer `document.createElement()` + property assignment over `innerHTML`
- When using `innerHTML`, always escape user content with `esc()` from `src/renderer/dom-utils.ts` — **renderer root, not `components/`** (`import { esc } from '../dom-utils.js'`). Same module: `areaLabel()`, `scoreColor()`, `createPlanModeRow()`.
- Use `classList.toggle()` / `classList.add()` / `classList.remove()` for conditional classes
- Use `element.dataset.*` for data attributes

### Text selection preservation
Components that re-render periodically (timers, event-driven updates) must check for active text selection before wiping the DOM. Destroying DOM nodes while the user is selecting text clears their selection. Guard re-renders like this:

```typescript
const sel = window.getSelection();
if (sel && sel.rangeCount > 0 && !sel.isCollapsed && container.contains(sel.anchorNode)) {
  return; // skip render — user is selecting text
}
```

Also ensure clickable containers that hold selectable text use `stopPropagation()` on the text element to prevent click-to-select from triggering the parent's click handler, and set `user-select: text; cursor: text;` in CSS.

## CSS File Organization

**Register every stylesheet.** `src/renderer/styles.css` is the `@import` manifest, `src/renderer/index.html` links only `styles.css` (+ `xterm.css`, `vendor/gridstack.min.css`), and `scripts/copy-assets.js` copies `styles/` wholesale. A new CSS file that is not added to `styles.css` is **never loaded** — it ships and does nothing. Order in the manifest is cascade order; a file that must override another comes after it.

Add styles to the appropriate existing CSS file — do not create new CSS files unless introducing a wholly new component area:

| File | Contents |
|------|----------|
| `styles/base.css` | CSS variables, resets, global button/badge classes |
| `styles/modals.css` | Modal, custom select, config sections, path autocomplete |
| `styles/tabs.css` | Main area, tab bar, icon buttons, context menus, tab groups, the global `@keyframes pulse` (reused by `.card-status-dot.working` and `help-shared.ts` — never redefine it) |
| `styles/sidebar.css` | Sidebar, project list, update banner |
| `styles/terminal.css` | Terminal container, status bar, exit overlay |
| `styles/search.css` | Shared overlay bar base, in-pane search bar, match highlighting |
| `styles/alerts.css` | Insight alert banners, readiness badges |
| `styles/dialogs.css` | Session search palette and other dialog shells |
| `styles/preferences.css` | Preferences modal, section toggles |
| `styles/session-history.css` | Session history list |
| `styles/file-viewer.css` | File viewer overlay, diff display, area badges |
| `styles/git-panel.css` | Git panel, worktree selector |
| `styles/file-tree.css` | File tree rows |
| `styles/mcp-inspector.css` | MCP inspector pane |
| `styles/session-inspector.css` | Session inspector panel |
| `styles/usage.css` | Provider usage-stats widget |
| `styles/debug-panel.css` | Debug panel |
| `styles/p2p-sharing.css` | P2P session sharing (`.share-btn` and its `.hidden` toggle) |
| `styles/browser-tab.css` | Browser tab strip |
| `styles/kanban.css` | Board view, card status dots |
| `styles/team.css` | Team tab (`.team-card-*`, team picker) |
| `styles/project-tab.css` | Project tab shell |
| `styles/widgets.css` | Project-tab toolbar (Add Widget / Edit layout), widget cards, GitHub widgets |
| `styles/chrome-import.css` | Chrome import wizard |

## i18n

All user-facing strings go through `t()` from `src/renderer/i18n.ts` (`t('namespace.key', vars?)`, `{name}` interpolation). Locales are `en` + `zh-CN` with English fallback, and **`src/renderer/i18n.test.ts:145` enforces key parity between `locales/en.json` and `locales/zh-CN.json`** — add the key to both files in the same commit. Components initialize before `appState.load()`/`initI18n()`, so anything rendering translated text must re-apply on `state-loaded` / `preferences-changed` (or `onLocaleChange()`); see the locale contract at the top of `docs/ui-conventions.md`.
