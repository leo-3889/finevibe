// @vitest-environment jsdom
// git-status-bar.ts owns two surfaces: the one-line status bar in the tab
// strip (renderGitStatus) and the branch picker that opens off it
// (showBranchContextMenu + its create-branch modal). Both read the git-status
// cache and talk to `window.finevibe.git`, so those two are the only things
// stubbed here; menu.ts / dom-utils / custom-select stay real because they are
// plain DOM and their behavior (dismissal, escaping, option lookup) is part of
// what these tests assert.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GitStatus } from '../../git-status.js';

/** dom.ts captures `#git-status` at import time, so the element must exist
 *  before the module under test is imported (see tab-bar/index.test.ts). */
document.body.innerHTML = '<div id="git-status"></div>';

const h = vi.hoisted(() => ({
  activeProject: null as { id: string } | null,
  status: null as GitStatus | null,
  gitPath: '/repo',
  listBranches: vi.fn(),
  checkoutBranch: vi.fn(),
  createBranch: vi.fn(),
  refreshGitStatus: vi.fn(),
}));

vi.mock('../../state.js', () => ({
  appState: { get activeProject() { return h.activeProject; } },
}));

vi.mock('../../git-status.js', () => ({
  getGitStatus: () => h.status,
  getActiveGitPath: () => h.gitPath,
  refreshGitStatus: h.refreshGitStatus,
}));

vi.mock('../modal.js', () => ({
  showModal: vi.fn(),
  closeModal: vi.fn(),
  setModalError: vi.fn(),
}));

import { showModal, closeModal, setModalError } from '../modal.js';
import { setActiveContextMenu } from './menu.js';

interface Branch { name: string; current: boolean }

// The component reaches the git IPC surface through `window.finevibe.git`;
// delegate to the hoisted spies so each test can re-arm them.
Object.defineProperty(window, 'finevibe', {
  configurable: true,
  value: {
    git: {
      listBranches: (gitPath: string) => h.listBranches(gitPath),
      checkoutBranch: (gitPath: string, branch: string) => h.checkoutBranch(gitPath, branch),
      createBranch: (gitPath: string, branch: string) => h.createBranch(gitPath, branch),
    },
  },
});

const gitStatusBar = await import('./git-status-bar.js');
const renderGitStatus = gitStatusBar.renderGitStatus;
const showBranchContextMenu = gitStatusBar.showBranchContextMenu;

function status(over: Partial<GitStatus>): GitStatus {
  return {
    isGitRepo: true,
    branch: 'main',
    ahead: 0, behind: 0,
    staged: 0, modified: 0, untracked: 0, conflicted: 0,
    ...over,
  } as GitStatus;
}

function bar(): HTMLElement {
  return document.getElementById('git-status')!;
}

/** The branch menu is the single app-wide context menu; menu.ts owns it. */
function openMenu(): HTMLElement {
  return document.querySelector('.tab-context-menu') as HTMLElement;
}

/** True while the app-wide context menu is on screen. */
function menuOpen(): boolean {
  return document.querySelector('.tab-context-menu') !== null;
}

function menuItems(container: ParentNode = document): HTMLElement[] {
  return [...container.querySelectorAll<HTMLElement>('.tab-context-menu-item')];
}

function click(el: Element): void {
  el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
}

function key(el: Element, k: string): void {
  el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
}

async function flush(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

beforeEach(() => {
  vi.resetModules();
  h.activeProject = { id: 'p1' };
  h.status = null;
  h.gitPath = '/repo';
  h.listBranches.mockReset().mockResolvedValue([] as Branch[]);
  h.checkoutBranch.mockReset().mockResolvedValue(undefined);
  h.createBranch.mockReset().mockResolvedValue(undefined);
  h.refreshGitStatus.mockReset();
  bar().innerHTML = '';
  for (const el of [...document.body.querySelectorAll('.tab-context-menu')]) el.remove();
  // jsdom has no layout, so the keyboard highlight's scroll-into-view is a stub.
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal('confirm', vi.fn(() => true));
  vi.stubGlobal('alert', vi.fn());
  vi.mocked(showModal).mockClear();
  vi.mocked(closeModal).mockClear();
  vi.mocked(setModalError).mockClear();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('renderGitStatus', () => {
  it('clears the bar when no project is active', () => { // prettier-ignore
    h.activeProject = null;
    renderGitStatus();
    expect(bar().innerHTML).toBe('');
  });

  it('renders an empty bar when there is no cached status', () => {
    h.status = null;
    renderGitStatus();
    expect(bar().innerHTML).toBe('');
  });

  it('renders an empty bar for a non-git project', () => {
    h.status = status({ isGitRepo: false });
    renderGitStatus();
    expect(bar().innerHTML).toBe('');
  });

  it('surfaces an oversized status as a warning instead of a clean bar', () => {
    // C5G-05: an ENOBUFS `git status` reads as zero changes; the bar must not
    // claim the repo is clean.
    h.status = status({ errored: true });
    renderGitStatus();
    expect(bar().querySelector('.git-conflicted')?.textContent).toBe('⚠ !');
    expect(bar().innerHTML).not.toContain('git-branch');
  });

  it('renders every non-zero counter in order', () => {
    h.status = status({
      branch: 'release/2',
      ahead: 3, behind: 5,
      staged: 1, modified: 2, untracked: 4, conflicted: 6,
    });
    renderGitStatus();
    expect(bar().innerHTML).toBe(
      '<span class="git-branch">⎇ release/2</span> '
      + '<span class="git-ahead-behind">↑3 ↓5</span> '
      + '<span class="git-staged">+1</span> '
      + '<span class="git-modified">~2</span> '
      + '<span class="git-untracked">?4</span> '
      + '<span class="git-conflicted">!6</span>',
    );
  });

  it('omits the ahead/behind chip when neither side is ahead', () => {
    h.status = status({ modified: 1 });
    renderGitStatus();
    expect(bar().querySelector('.git-ahead-behind')).toBeNull();
    expect(bar().querySelector('.git-modified')?.textContent).toBe('~1');
  });

  it('renders only the branch chip on a clean repo', () => {
    h.status = status({});
    renderGitStatus();
    expect(bar().querySelectorAll('span')).toHaveLength(1);
    expect(bar().querySelector('.git-branch')?.textContent).toBe('⎇ main');
  });

  it('renders no branch chip when the status has no branch name', () => {
    h.status = status({ branch: '' });
    renderGitStatus();
    expect(bar().innerHTML).toBe('');
  });

  it('escapes a hostile branch name', () => {
    h.status = status({ branch: '<img src=x onerror=alert(1)>' });
    renderGitStatus();
    expect(bar().querySelector('img')).toBeNull();
    expect(bar().querySelector('.git-branch')?.textContent).toBe('⎇ <img src=x onerror=alert(1)>');
  });
});

describe('showBranchContextMenu - gating', () => {
  function clickEvent(): MouseEvent {
    return new MouseEvent('click', { bubbles: true, cancelable: true });
  }

  it('stops propagation and opens nothing without an active project', async () => {
    h.activeProject = null;
    const e = clickEvent();
    const spy = vi.spyOn(e, 'stopPropagation');
    await showBranchContextMenu(e);
    expect(spy).toHaveBeenCalled();
    expect(menuOpen()).toBe(false);
    expect(h.listBranches).not.toHaveBeenCalled();
  });

  it('opens nothing for a non-git project', async () => {
    h.status = status({ isGitRepo: false });
    await showBranchContextMenu(clickEvent());
    expect(menuOpen()).toBe(false);
  });

  it('shows a loading row, then the branch list', async () => {
    h.status = status({});
    h.listBranches.mockResolvedValue([
      { name: 'main', current: true },
      { name: 'feature/x', current: false },
    ]);
    const promise = showBranchContextMenu(clickEvent());
    expect(openMenu().textContent).toContain('Loading branches');
    expect(h.listBranches).toHaveBeenCalledWith('/repo');
    await promise;

    const menu = openMenu();
    expect(menu.querySelector('.branch-search-input')).not.toBeNull();
    // Two branch rows plus the trailing "Create New Branch…" row.
    expect(menuItems(menu)).toHaveLength(3);
    expect(menuItems(menu)[0].textContent).toBe('✓ main');
    expect(menuItems(menu)[1].textContent).toBe('  feature/x');
    expect(menuItems(menu)[0].classList.contains('active')).toBe(true);
    // The create row is appended after a separator, outside the list container.
    expect(menu.querySelector('.tab-context-menu-separator')).not.toBeNull();
    expect(menuItems(menu).at(-1)?.textContent).toBe('Create New Branch…');
  });

  it('aborts the fill-in when the menu was dismissed while loading', async () => {
    h.status = status({});
    h.listBranches.mockImplementation(async () => {
      // Dismissal is menu.ts state, not just DOM: the guard compares against it.
      setActiveContextMenu(null);
      document.querySelector('.tab-context-menu')?.remove();
      return [{ name: 'main', current: true }];
    });
    await showBranchContextMenu(clickEvent());
    // The dismissed menu object is gone from the DOM; no search box was built.
    expect(document.querySelector('.branch-search-input')).toBeNull();
  });

  it('renders an error row when listing branches fails', async () => {
    h.status = status({});
    h.listBranches.mockRejectedValue(new Error('boom'));
    await showBranchContextMenu(clickEvent());
    const menu = openMenu();
    expect(menu.querySelector('.branch-list-container')).toBeNull();
    expect(menu.textContent).toContain('Failed to load branches');
  });

  it('stays silent on failure if the menu was dismissed meanwhile', async () => {
    h.status = status({});
    h.listBranches.mockImplementation(async () => {
      setActiveContextMenu(null);
      document.querySelector('.tab-context-menu')?.remove();
      throw new Error('boom');
    });
    await showBranchContextMenu(clickEvent());
    expect(document.querySelector('.tab-context-menu')).toBeNull();
    expect(document.body.textContent).not.toContain('Failed to load branches');
  });
});

describe('showBranchContextMenu - filtering', () => {
  beforeEach(async () => {
    h.status = status({});
    h.listBranches.mockResolvedValue([
      { name: 'main', current: true },
      { name: 'feature/Login', current: false },
      { name: 'feature/logout', current: false },
      { name: 'hotfix', current: false },
    ]);
    await showBranchContextMenu(new MouseEvent('click'));
  });

  it('filters case-insensitively as the user types', () => {
    const menu = openMenu();
    const input = menu.querySelector('.branch-search-input') as HTMLInputElement;
    input.value = 'FEATURE';
    input.dispatchEvent(new Event('input', { bubbles: true }));

    const items = menuItems(menu.querySelector('.branch-list-container')!);
    expect(items.map((el) => el.textContent)).toEqual(['  feature/Login', '  feature/logout']);
  });

  it('hides the list and resets the query when nothing matches', () => {
    const menu = openMenu();
    const container = menu.querySelector('.branch-list-container')!;
    const input = menu.querySelector('.branch-search-input') as HTMLInputElement;

    input.value = 'zzz';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    expect(menuItems(container)[0].textContent).toBe('No matching branches');
    expect(menuItems(container)[0].classList.contains('disabled')).toBe(true);

    input.value = '';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    expect(menuItems(container)).toHaveLength(4);
  });

  it('does not attach a click handler to the current branch', async () => {
    const menu = openMenu();
    const container = menu.querySelector('.branch-list-container')!;
    click(menuItems(container)[0]);
    await flush();
    expect(h.checkoutBranch).not.toHaveBeenCalled();
  });

  it('checks out and refreshes when a non-current branch is clicked', async () => {
    const menu = openMenu();
    const container = menu.querySelector('.branch-list-container')!;
    click(menuItems(container)[1]); // feature/Login
    await flush();
    expect(h.checkoutBranch).toHaveBeenCalledWith('/repo', 'feature/Login');
    expect(h.refreshGitStatus).toHaveBeenCalled();
    // Selecting a branch dismisses the menu.
    expect(document.querySelector('.tab-context-menu')).toBeNull();
  });
});

describe('showBranchContextMenu - keyboard', () => {
  beforeEach(async () => {
    h.status = status({});
    h.listBranches.mockResolvedValue([
      { name: 'main', current: true },
      { name: 'feature/a', current: false },
      { name: 'feature/b', current: false },
    ]);
    await showBranchContextMenu(new MouseEvent('click'));
  });

  function items(): HTMLElement[] {
    return menuItems(openMenu().querySelector('.branch-list-container')!);
  }

  function input(): HTMLInputElement {
    return openMenu().querySelector('.branch-search-input') as HTMLInputElement;
  }

  it('stops arrow keys from bubbling to the tab strip', () => {
    const ev = new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true });
    input().dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(true);
  });

  it('moves the highlight down and wraps past the end', () => {
    key(input(), 'ArrowDown');
    expect(items()[1].classList.contains('keyboard-active')).toBe(true);
    key(input(), 'ArrowDown');
    key(input(), 'ArrowDown'); // wraps to index 0 (main)
    expect(items()[0].classList.contains('keyboard-active')).toBe(true);
    expect(items()[2].classList.contains('keyboard-active')).toBe(false);
  });

  it('moves the highlight up and wraps before the start', () => {
    key(input(), 'ArrowUp');
    expect(items()[2].classList.contains('keyboard-active')).toBe(true);
  });

  it('follows the highlighted branch when Enter is pressed', async () => {
    key(input(), 'ArrowDown');
    key(input(), 'ArrowDown'); // feature/b
    key(input(), 'Enter');
    await flush();
    expect(h.checkoutBranch).toHaveBeenCalledWith('/repo', 'feature/b');
  });

  it('does nothing on Enter when the highlighted branch is current', async () => {
    key(input(), 'Enter'); // index 0 is `main`, the current branch
    await flush();
    expect(h.checkoutBranch).not.toHaveBeenCalled();
    expect(menuOpen()).toBe(true);
  });

  it('closes the menu on Escape without checking anything out', async () => {
    key(input(), 'Escape');
    expect(document.querySelector('.tab-context-menu')).toBeNull();
    expect(h.checkoutBranch).not.toHaveBeenCalled();
  });

  it('ignores unrelated keys', async () => {
    key(input(), 'a');
    await flush();
    expect(h.checkoutBranch).not.toHaveBeenCalled();
    expect(menuOpen()).toBe(true);
  });

  it('tracks the mouse hover as the keyboard highlight', async () => {
    items()[2].dispatchEvent(new MouseEvent('mouseenter'));
    expect(items()[2].classList.contains('keyboard-active')).toBe(true);
    key(input(), 'Enter');
    await flush();
    expect(h.checkoutBranch).toHaveBeenCalledWith('/repo', 'feature/b');
  });

  it('survives the arrow keys while the filter matches nothing', () => {
    input().value = 'zzz';
    input().dispatchEvent(new Event('input', { bubbles: true }));
    key(input(), 'ArrowDown');
    key(input(), 'ArrowUp');
    expect(items()[0].textContent).toBe('No matching branches');
    expect(h.checkoutBranch).not.toHaveBeenCalled();
  });
});

describe('showBranchContextMenu - dirty tree guard', () => {
  beforeEach(async () => {
    h.status = status({});
    h.listBranches.mockResolvedValue([
      { name: 'main', current: true },
      { name: 'other', current: false },
    ]);
  });

  async function pickSecondBranch(): Promise<void> {
    await showBranchContextMenu(new MouseEvent('click'));
    const container = openMenu().querySelector('.branch-list-container')!;
    click(menuItems(container)[1]);
    await flush();
  }

  it('checks out straight away on a clean tree', async () => {
    h.status = status({});
    await pickSecondBranch();
    expect(confirm).not.toHaveBeenCalled();
    expect(h.checkoutBranch).toHaveBeenCalled();
  });

  it('counts conflicted files as dirty and asks before switching', async () => {
    h.status = status({ conflicted: 2 });
    await pickSecondBranch();
    expect(confirm).toHaveBeenCalledWith('You have uncommitted changes. Switch to "other" anyway?');
    expect(h.checkoutBranch).toHaveBeenCalledWith('/repo', 'other');
  });

  it('aborts the checkout when the user declines', async () => {
    vi.stubGlobal('confirm', vi.fn(() => false));
    h.status = status({ modified: 3 });
    await pickSecondBranch();
    expect(confirm).toHaveBeenCalled();
    expect(h.checkoutBranch).not.toHaveBeenCalled();
    expect(h.refreshGitStatus).not.toHaveBeenCalled();
  });

  it('reports a failed checkout', async () => {
    h.status = status({});
    h.checkoutBranch.mockRejectedValue(new Error('not a git repo'));
    await pickSecondBranch();
    expect(alert).toHaveBeenCalledWith('Failed to switch branch: not a git repo');
  });

  it('reports a non-Error checkout rejection', async () => {
    h.status = status({});
    h.checkoutBranch.mockRejectedValue('spawn ENOENT');
    await pickSecondBranch();
    expect(alert).toHaveBeenCalledWith('Failed to switch branch: spawn ENOENT');
  });

  it('skips the dirty check when the project vanished meanwhile', async () => {
    // switchBranch re-reads the active project; a null one means no fresh status,
    // so the switch proceeds unconfirmed rather than throwing on a null read.
    h.status = status({ modified: 4 });
    await showBranchContextMenu(new MouseEvent('click'));
    h.activeProject = null;
    const container = openMenu().querySelector('.branch-list-container')!;
    click(menuItems(container)[1]);
    await flush();
    expect(confirm).not.toHaveBeenCalled();
    expect(h.checkoutBranch).toHaveBeenCalledWith('/repo', 'other');
  });
});

describe('create-branch flow', () => {
  /** The submit handler showModal received, with the values modal.ts would collect. */
  function submit(values: Record<string, string>): Promise<void> {
    const call = vi.mocked(showModal).mock.calls.at(-1);
    const onConfirm = call?.[2] as (v: Record<string, string>) => Promise<void>;
    return onConfirm(values);
  }

  async function openCreateDialog(): Promise<void> {
    h.status = status({});
    h.listBranches.mockResolvedValue([{ name: 'main', current: true }]);
    await showBranchContextMenu(new MouseEvent('click'));
    const menu = openMenu();
    click(menuItems(menu).at(-1)!); // 'Create New Branch…'
    await flush();
  }

  it('opens the modal with a single branch-name field', async () => {
    await openCreateDialog();
    expect(vi.mocked(showModal)).toHaveBeenCalledWith(
      'Create New Branch',
      [{ label: 'Branch name', id: 'branch-name', placeholder: 'feature/my-branch' }],
      expect.any(Function),
    );
  });

  it('rejects an empty name without spawning git', async () => {
    await openCreateDialog();
    await submit({ 'branch-name': '   ' });
    expect(vi.mocked(setModalError)).toHaveBeenCalledWith('branch-name', 'Branch name is required');
    expect(h.createBranch).not.toHaveBeenCalled();
    expect(vi.mocked(closeModal)).not.toHaveBeenCalled();
  });

  it('rejects a name containing whitespace', async () => {
    await openCreateDialog();
    await submit({ 'branch-name': 'my branch' });
    expect(vi.mocked(setModalError)).toHaveBeenCalledWith('branch-name', 'Branch name cannot contain spaces');
    expect(h.createBranch).not.toHaveBeenCalled();
  });

  it('trims, creates, closes and refreshes', async () => {
    await openCreateDialog();
    await submit({ 'branch-name': '  feature/ok  ' });
    expect(h.createBranch).toHaveBeenCalledWith('/repo', 'feature/ok');
    expect(vi.mocked(closeModal)).toHaveBeenCalled();
    expect(h.refreshGitStatus).toHaveBeenCalled();
    expect(vi.mocked(setModalError)).not.toHaveBeenCalled();
  });

  it('surfaces the git error inside the modal', async () => {
    h.createBranch.mockRejectedValue(new Error('branch already exists'));
    await openCreateDialog();
    await submit({ 'branch-name': 'dupe' });
    expect(vi.mocked(setModalError)).toHaveBeenCalledWith('branch-name', 'branch already exists');
    expect(vi.mocked(closeModal)).not.toHaveBeenCalled();
  });

  it('falls back to a generic message for a non-Error rejection', async () => {
    h.createBranch.mockRejectedValue('nope');
    await openCreateDialog();
    await submit({ 'branch-name': 'dupe' });
    expect(vi.mocked(setModalError)).toHaveBeenCalledWith('branch-name', 'Failed to create branch');
  });

  it('releases the re-entry guard so a second submit still works', async () => {
    // C2R-07: the guard arms synchronously and must release in `finally`, or a
    // rejected first attempt would wedge the dialog forever.
    h.createBranch.mockRejectedValueOnce(new Error('transient'));
    await openCreateDialog();
    await submit({ 'branch-name': 'first' });
    h.createBranch.mockResolvedValue(undefined);
    await submit({ 'branch-name': 'second' });
    expect(h.createBranch).toHaveBeenCalledTimes(2);
    expect(vi.mocked(closeModal)).toHaveBeenCalled();
  });

  it('ignores a second submit while one is still in flight', async () => {
    const gate = { release: null as null | (() => void) };
    h.createBranch.mockImplementation(() => new Promise<void>((resolve) => { gate.release = resolve; }));
    await openCreateDialog();
    const first = submit({ 'branch-name': 'a' });
    await submit({ 'branch-name': 'b' }); // swallowed by the guard
    gate.release?.();
    await first;
    expect(h.createBranch).toHaveBeenCalledTimes(1);
  });
});