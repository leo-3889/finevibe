# UI conventions

> **Read this when** building renderer UI — tabs, modals, terminal paste/mouse behavior, status
> glyphs, or accessibility — or when adding a component, shortcut, or preference-driven surface.
>
> **Key facts**
> - Use existing components, theme CSS variables and the modal manager; never native `<select>` elements or
> hard-coded colors.
> - Components initialize before `appState.load()`/`initI18n()` run: anything translated or preference-driven
> must re-apply on `state-loaded`/`preferences-changed` (`initI18n` in `src/renderer/index.ts` stores the resolved
> locale at every launch, which emits `preferences-changed`). Only theme/zoom may read persisted state synchronously at
> startup, from the `store:startup-prefs` channel (`src/renderer/index.ts`) — waiting on the async `store:load`
> paints a frame in the wrong theme. Nothing else may read persisted state synchronously.
> - Open file tabs only through `openFileReaderChecked` so a missing file leaves no stale tab; rendered
> Markdown links are intercepted to prevent navigation away from the app.
> - `src/renderer/shortcuts.ts` suppresses app shortcuts while a text field owns the keyboard and while a
> modal is open; a new popover overlay must focus a text input on open or shortcuts stay live behind it.
> - Terminal attachment paste has one fixed precedence (files and image paths → plain text → markup →
> literal passthrough); injected paths are shell-quoted per platform (`quoteShellPath`,
> `src/renderer/components/terminal-utils.ts`), and per-provider attachment handling must not be added.
> - Left-drag inside a terminal is a local selection unless the TUI mouse mode preference is on (mouse-forwarding gate,
> `src/renderer/components/terminal-utils.ts`); right-click is conditional on selection state, and Alt+left is
> the escape hatch.
> - All session-status surfaces must render from the single `STATUS_GLYPH` table and `STATUS_PRIORITY` list
> (`src/renderer/session-activity.ts`, `src/renderer/project-status.ts`) — one list drives both row order and
> the project dot.
> - New interactive surfaces follow bounded accessibility: give landmarks roles/labels, alert banners mount as
> `role="status" aria-live="polite"`, and label only interaction the code implements
> (`src/renderer/index.html`, `styles/kanban.css` for board cards).

**Sections**
- [Components, tabs and file readers](#components-tabs-and-file-readers)
- [Add-project modal and git cloning](#add-project-modal-and-git-cloning)
- [Shortcuts, modals and focus](#shortcuts-modals-and-focus)
- [Previews and limits](#previews-and-limits)
- [Terminal paste and mouse behavior](#terminal-paste-and-mouse-behavior)
- [Lead-review surfaces and tab naming](#lead-review-surfaces-and-tab-naming)
- [Clipboard text paste and accessibility](#clipboard-text-paste-and-accessibility)
- [Session status glyphs](#session-status-glyphs)

## Components, tabs and file readers

Use the existing renderer components, CSS theme variables, modal manager and custom controls. Avoid native
`<select>` elements and hard-coded colors. Tab groups render as a
`.tab-group` wrapper widget inside the tab strip (`components/tab-bar/tab-list.ts`): the label carries the
group name + member count (full text in `title`, `tab.group.tooltip`), colors come only from the
`--tab-group-1..6` theme variables via `color-mix` tints, and the label's inline rename input is a tab-bar
text field — shortcut suppression follows the `.tab-name input` field-guard semantics (`split-layout.ts`
rename-focus guard includes `.tab-group-name input`).

Open file reader tabs through `openFileReaderChecked` so a missing file does not leave a stale tab. Rendered
Markdown links are intercepted to prevent navigation away from the Electron app document.
`src/renderer/i18n.ts` handles English and Chinese with English fallback; only the supported UI areas are
translated today.

When planning a new feature, consider whether a Preferences setting is useful. Update tests and these
contracts when adding a component or lifecycle behavior.

## Add-project modal and git cloning

The Add-project modal (`promptNewProject`) treats its path field as a git-URL field when
`detectGitCheckoutUrl` (`src/shared/git-url.ts`) recognizes a GitHub/Codeberg clone URL: the confirm button
label swaps in place on `#modal-confirm` (showModal's `confirmLabel` is fixed at open), the name field fills
from the repo, path autocomplete is suppressed (a URL's dirPart is not a filesystem path), and confirm runs
the clone through `fs:cloneRepo` before `addProject`. The `defaultProjectsFolder` preference (General section,
read-only row set through the `fs.browseDirectory` picker) pre-fills the path as `<folder>/<name>` under the
same manual-edit-guard style used for name auto-fill; the clone destination is main-gated like the pre-project
picker (home tree / known roots, explicit confirm outside home).

## Shortcuts, modals and focus

`src/renderer/shortcuts.ts` suppresses app shortcuts while a text field owns the keyboard
(input/textarea/select/contenteditable outside a `.xterm` pane) and while a modal is open — a visible
`#modal-overlay` (shared modal manager) or any visible `.modal-overlay` root (`modal-shell` dialogs; zoom +
Help pass through) (`6af0c7a`). `setOverride` warns (never blocks) when a recorded chord is one the macOS
application menu registers for itself — `Preferences…` Cmd+, (row 77 — with `Close Window` Cmd+Shift+W these
are the two non-role accelerators the mac template registers) plus the role defaults left on their keys (Cmd+Q
quit, Cmd+H hide, Cmd+M minimize…) (`MAC_MENU_OWNED_CHORDS`, mirroring `src/main/menu.ts`, whose mac test pins
that no OTHER non-role item claims a key): a native menu accelerator is consumed before the renderer's keydown
listener, so such a binding is dead rather than contested (row 117). Popover overlays outside that guard rely
on typing suppression through their focused input; the shared overlay roots are share, team-picker,
team-picker-detail, quick-open, session-palette, flow-picker and send-menu. A new overlay in that set must
focus a text input on open, or app shortcuts stay live behind it. The shared `#modal-overlay` dialogs record
the focused element on open and `closeModal()` restores it after the hide (only when it is still connected and
not `body`), so a dialog opened from a live input — the Ask AI composer's "send to custom session" path into
the New Session modal — hands keyboard focus back on Cancel/Create. The New Session modal stacks its rows Name
→ Persona → Prompt → Arguments/keep → Env/keep, with Provider first and Profile last when they are offered.

## Previews and limits

File-reader previews render bounded pages (2,000 lines / 128 Ki characters) rather than a DOM for the entire
file. The partial-preview notice explains that search covers the displayed page and long lines may be
truncated. Previous/Next and go-to-line navigate the source without splitting every line into a retained
array. Both raw and rendered Markdown use the same page budget. Untracked Git diff previews reject inputs over
256 KiB, over 5,000 lines, or containing NUL bytes, with an explanatory message.

## Terminal paste and mouse behavior

Terminal attachments are paths, and every paste route injects the same content with one precedence: file
lists and a materialised image path, then plain text, then a rich-text copy's markup source (only when it carries
no plain text), then a literal Ctrl+V passthrough for flavors neither side translates; an empty
clipboard sends nothing. A file dropped on a session terminal or a project shell types its path into the PTY
(`attachFileDropHandler`). Injected file paths are shell-quoted per the PTY's platform before typing — POSIX
single quotes, Windows double quotes (`quoteShellPath`) — so a name with spaces arrives as one argument
(`9b206f9`); a Windows path containing `"` is refused and named in the pane alert banner, mirroring the spawn
path's rejection of quote-bearing arguments (see [security boundaries](security-boundaries.md)). A native
paste event hands over File objects (screenshots, Explorer/Finder file copies); when main reads the clipboard
(Windows Ctrl+V, the context menu) it decodes the file-list formats — `FileNameW`, `CF_HDROP` (DROPFILES
`fWide` at offset 12), the Finder plist and `text/uri-list` — and writes pathless clipboard images to the
paste temp directory under a generated name (`pasteIntoTerminal` and `attachImagePasteHandler` in
`src/renderer/components/terminal-utils.ts`, `clipboard:readForPaste` in `src/main/ipc-handlers.ts`). The file
list outranks the clipboard's plain text because a file-manager copy leaves the file name there as a
by-product. The provider reads the file, which keeps one contract across all seven CLIs — do not add
per-provider attachment handling.

- By default left-drag inside a terminal is a local selection: the mouse-forwarding gate
  (`attachMouseForwardingGate` in `src/renderer/components/terminal-utils.ts`, audit rows 60/69) claims every
  plain left press, so a TUI that grabs the mouse (`fzf --mouse`, lazygit, btop, `vim` with `mouse=`) receives
  no left clicks — while wheel and middle stay forwarded and keyboard `Shift` still reaches apps. Right-click
  is the one conditional: while a selection is active the gate claims the right-press
  (`terminal.hasSelection()`, the public xterm API) so a finished drag survives the right-click that copies it
  — no held left button — and with no selection it forwards to the TUI as before, leaving `vim`/pi right-click
  behavior untouched. Alt+left (Option+left on mac) is the escape hatch back to the app. The TUI mouse mode
  preference (`tuiMouseMode`, read per press) turns it around: plain left goes to the app, and Shift+drag (also
  Option+drag on macOS) selects.

## Lead-review surfaces and tab naming

A lead-review verdict (team-lead-persona-plan M2/I2) renders as a compact one-liner, never a panel:
`.board-card-review` (glyph + `board.card.reviewApproved`/`reviewFlagged`, summary in the tooltip,
`.approved`/`.flagged` tinted with `--status-completed`/`--status-waiting`) at the end of a Kanban card, and
`.inspector-lead-marker` in the session-inspector header for a session with no board card. Both read the same
`LeadReviewNote` through `src/renderer/lead-review.ts`; the summary is capped at write time
(`LEAD_REVIEW_SUMMARY_MAX_CHARS`), so surfaces truncate nothing. No dedicated Lead panel in v1 (open question
2).
The gate that consumes those verdicts is per board, not per project (team-lead-persona-plan M2b/I4): the board
has no settings panel, so the one board-wide switch rides a header gear (`.board-settings-btn`, next to the
help `?`) that opens the board's own context menu, where a checked item is a `✓` prefix in the label
(`MenuOption` has no checked state — the tag-color menu already spells selection in the label) and an item
whose prerequisite is missing is disabled with the label naming the prerequisite ("enable the project lead
first"). A refused card move is never silent: it speaks through `showBoardNotice`
(`src/renderer/board-notice.ts`), the board's copy of the app's self-removing bottom toast
(`showHistoryToast`), mounted as `role="status" aria-live="polite"`. A new per-board switch belongs in that
menu, and its visible state must be added to `boardChangeKey` (`board-view.ts`) or the header shows a stale
checkmark.

Tab names carry display-only text prefixes through one seam: `tabNamePrefix()` in
`components/tab-bar/tab-list.ts` composes the `DIFF`/`P2P`/`WEB` badges, the provider icon and the kanban
tab's `LEAD` badge (rendered only while `ProjectRecord.lead.enabled`, named in its `title`; `.tab-lead-badge`
in `styles/kanban.css`, accent-tinted) before the escaped name, in the full render and in
`patchTabMetadata` (`updateTabStatus` touches only the dot and the tooltip), never in `session.name`.

See [performance and resource limits](performance.md) for the current user-facing limits. Preview search is
page-local; navigation resets search decorations. Bounded rendered Markdown may end inside a block at a page
boundary.

## Clipboard text paste and accessibility

The text of a paste arrives through the native paste event on every platform (clipboard plan P1): Windows
`Ctrl+V` reaches Chromium's paste handler and xterm writes the text itself, so a plain-text paste performs no
clipboard IPC at all; main's `clipboard:readForPaste` serves only what the event cannot carry — file-only
copies, the context-menu Paste, markup-only copies, and images. Text that main reads beyond 8 Mi characters is cut at
the bound and the pane banner names the limit (P4, `textTruncated`) — a capped copy is never silently lossy.
Sources: [terminal input handlers](../src/renderer/components/terminal-utils.ts) and
[clipboard paste IPC](../src/main/ipc-handlers.ts).

Accessibility is bounded on purpose (2026-10-28 audit): the app carries **roles and labels at the landmarks
users navigate**, not app-wide ARIA. The tab strip (`#tab-list`) is a `role="tablist"` and each tab sets
`role="tab"` + `aria-selected`; the sidebar regions (`#project-list` as `role="list"` with `role="listitem"`
rows, `#sidebar-active-sessions`, `#sidebar-discussions`) carry `aria-label`s (the project search field above
the list, §31, is labelled, sets `aria-controls="project-list"` and points `aria-activedescendant` at the
keyboard-highlighted row), `#main-area` is `role="main"`, and icon-only buttons keep their `aria-label`
(translated on locale change where a key exists). Alert banners mount as `role="status" aria-live="polite"` so
a banner over a live terminal is announced. Board cards set `role="button"` + `aria-label` with the task title
and `tabindex="0"`: Enter/Space on a focused card runs the same action as a card-body click (keys raised by
nested buttons stay with the button, Space's page-scroll is suppressed), and the focus ring is drawn by
`.board-card:focus-visible` in `styles/kanban.css` — the mouse/drag-only design with the missing keyboard half
added (audit row 15, 2026-10-28). New interactive surfaces follow the same rule: label what exists, claim only
interaction the code implements.

Sources: [tab list](../src/renderer/components/tab-bar/tab-list.ts),
[alert banner](../src/renderer/components/alert-banner.ts),
[board card](../src/renderer/components/board/board-card.ts), [shell](../src/renderer/index.html).

## Session status glyphs

Every session-status surface renders one of six typographic glyphs from `STATUS_GLYPH`
(`src/renderer/session-activity.ts:11-21`): the sidebar project dot, the active-sessions row, the tab strip,
the Kanban card dot and the Preferences help legend. The glyphs are simple punctuation, not emoji, so they are
themeable via CSS color and identical across platforms.

| State | Glyph | Color variable (resolved) | Set by |
|---|---|---|---|
| `input` | `??` | `--status-input` = `#e67e22` (`styles/base.css:53,102,139`) | Hooks `PermissionRequest` and `Elicitation` (`src/main/claude-cli.ts:609,612`) plus the `PreToolUse` matcher for `AskUserQuestion|ExitPlanMode` (`claude-cli.ts:207,655-666`), relayed through `setHookStatus` (`src/renderer/session-activity.ts:189`) |
| `ready` | `·` | `--text-muted` = `#5d6172` dark / `#9498aa` light (`styles/base.css:36,91,128`) | The CLI is running and nothing has been asked yet: spawn seed `initSession` (`src/renderer/session-activity.ts`), the `SessionStart` hook of Claude Code, Codex, Copilot and Gemini, and the first poll of a transcript with no turn (`src/main/session-transcript-sync.ts`) |
| `waiting` | `?` | `--status-waiting` = `#f4b400` (`styles/base.css:52,101,138`) | The turn stopped early: the `StopFailure` hook, an `error`/`aborted` transcript turn, and Esc/`Interrupted` via `notifyInterrupt` (`session-activity.ts:298-306`, `src/renderer/index.ts:171-190`) |
| `working` | `…` | `--status-working` = `var(--accent)` = `#8588f2` dark / `#5a5ee6` light (`styles/base.css:51,100,137` + `39,92,129`) | `UserPromptSubmit`/`PostToolUse`/`PostToolUseFailure`/`ElicitationResult` hooks (`claude-cli.ts:598-614`), transcript-tail polling for hookless CLIs (`src/main/hook-status.ts:142-147`), and a held `completed` while subagents are in flight (`session-activity.ts:225-232`) |
| `completed` | `✓` | `--status-completed` = `#34a853` (`styles/base.css:54,103,140`) | `Stop` hook (`claude-cli.ts:607`); held as `working` while children are in flight (`session-activity.ts:225-232`) |
| `stopped` | `○` | `--text-muted` = `#5d6172` dark / `#9498aa` light (`styles/base.css:36,91,128`) | Absence of a state entry: a session restored from state whose pane was never opened, or one removed (`removeSession` at `session-activity.ts:308`, the `getStatus` default at `:318`) |

Three things the glyph alone does not tell you:

- `waiting` and `input` are a color-first pair: yellow `#f4b400` vs orange `#e67e22`. They shared the `?`
  glyph until 2026-12-06, when commit `1eaf0ff4` gave `input` its own `??` because at 12px the yellow/orange
  pair was the one most likely to be misread. The color split remains the fast discriminator.
- `ready` (`·`, middle dot) and `stopped` (`○`, open circle) are both `--text-muted` and are told apart by dot
  shape only: `stopped` means the session never started in this app run, `ready` means its CLI is running and
  has not been asked anything. `ready` raises no notification, sound or unread mark. An exited session renders
  no glyph at all; its tab disappears. A project with no sessions shows `stopped`.
- `input` is produced by Claude Code only; a permission prompt in another CLI keeps showing `working`.

The aggregate order is `input > waiting > working > completed > ready > stopped`, owner-set 2026-12-06
(`src/renderer/project-status.ts:3-9`). One list, `STATUS_PRIORITY` (`project-status.ts:10`), drives both the
active-sessions row order inside each starred/unstarred group (starred projects sort first;
`selectActiveSessions` in `src/renderer/components/active-sessions-panel.ts`) and the project dot via
`getProjectStatus` (`project-status.ts:11-18`, rendered at `src/renderer/components/sidebar.ts:199,665,688`),
so changing the array re-orders and re-tints both surfaces together. The tab strip shows the per-session
status, not the aggregate (`src/renderer/components/tab-bar/tab-list.ts:619,623`).

Per-surface color rules: `styles/tabs.css:88-112` (tab strip, `working`/`input` also pulse),
`styles/kanban.css:314-325` (card dot), `styles/sidebar.css:543-575` (project row). The help legend
(`src/renderer/components/preferences/help-section.ts:12-19`) lists all six states.

Sources: [session activity](../src/renderer/session-activity.ts),
[project status](../src/renderer/project-status.ts), [status colors](../src/renderer/styles/base.css).
