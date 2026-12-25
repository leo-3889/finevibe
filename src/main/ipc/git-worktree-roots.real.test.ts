/**
 * OPEN-260: the Git panel on a worktree that lives OUTSIDE the project folder.
 *
 * Real git, the real store and the real path gates: a repository with a linked
 * worktree beside it, driven through the registered IPC handlers. Only electron,
 * the watchers and the home folder (a temp one, so no real profile is read or
 * written) are replaced.
 */
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>());
const home = vi.hoisted(() => ({ dir: '' }));

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  const { mkdtempSync, realpathSync } = await import('fs');
  const { join } = await import('path');
  // `.native` expands Windows 8.3 names, so paths match the spelling git prints.
  home.dir = realpathSync.native(mkdtempSync(join(actual.tmpdir(), 'finevibe-wt-home-')));
  const homedir = () => home.dir;
  return { ...actual, homedir, default: { ...actual, homedir } };
});
vi.mock('electron', () => ({
  BrowserWindow: { fromWebContents: () => null },
  dialog: {},
  ipcMain: {
    handle: (channel: string, fn: (...a: unknown[]) => unknown) => { handlers.set(channel, fn); },
    on: (channel: string, fn: (...a: unknown[]) => unknown) => { handlers.set(channel, fn); },
  },
  shell: { openPath: vi.fn(async () => '') },
}));
vi.mock('../git-watcher', () => ({ startGitWatcher: vi.fn() }));
vi.mock('../file-watcher', () => ({ watchDir: vi.fn(), unwatchDir: vi.fn(), setFileWatcherWindow: vi.fn() }));
vi.mock('../main-window', () => ({ getMainWindow: () => null }));

import { unwatchDir, watchDir } from '../file-watcher';
import { invalidateCanonicalPathCache } from '../fs-utils';
import { getGitBinary, type GitFileEntry, type GitStatus, type GitWorktree } from '../git-status';
import { invalidateStateCache, saveStateSync } from '../store';
import { registerFsDomains } from './fs-domains';
import { registerGitDomains } from './git-domains';

const REFUSED = /not within a known project/;
const RM = { recursive: true, force: true, maxRetries: 10, retryDelay: 200 };

function git(cwd: string, ...args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
  });
}

/** Async so a synchronous throw of the gate reads as a rejection, as it does over IPC. */
async function call<T>(channel: string, ...args: unknown[]): Promise<T> {
  return await handlers.get(channel)!({ sender: {} }, ...args) as T;
}

function openProjects(...paths: string[]): void {
  saveStateSync({
    version: 1,
    projects: paths.map((p, i) => ({ id: `p${i}`, name: `p${i}`, path: p, sessions: [], activeSessionId: null })),
    activeProjectId: null,
    preferences: {},
  } as never);
}

describe('git worktree outside the project folder (OPEN-260)', { timeout: 60_000 }, () => {
  let template: string;
  let base: string;
  let project: string;
  let worktree: string;

  beforeAll(async () => {
    registerGitDomains({ notifyGitChanged: vi.fn() });
    registerFsDomains();
    await getGitBinary();
    // Built once and copied per test: git spawns dominate this file's time.
    template = path.join(home.dir, 'template');
    fs.mkdirSync(template);
    await git(template, 'init', '-q', '-b', 'main');
    await git(template, 'config', 'user.email', 'test@example.com');
    await git(template, 'config', 'user.name', 'Test');
    await git(template, 'config', 'core.autocrlf', 'false');
    fs.writeFileSync(path.join(template, 'a.txt'), 'one\n');
    await git(template, 'add', '.');
    await git(template, 'commit', '-qm', 'init');
  });

  beforeEach(async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(watchDir).mockClear();
    vi.mocked(unwatchDir).mockClear();
    invalidateStateCache();
    invalidateCanonicalPathCache();
    base = fs.mkdtempSync(path.join(path.dirname(home.dir), 'finevibe-wt-'));
    project = path.join(base, 'project');
    fs.cpSync(template, project, { recursive: true });
    worktree = path.join(base, 'beside');
    await git(project, 'worktree', 'add', '-q', '-b', 'side', worktree);
    openProjects(project);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.promises.rm(base, RM);
  });

  afterAll(async () => {
    await fs.promises.rm(home.dir, RM);
  });

  /** The worktree as the renderer knows it: the spelling main's own listing returned. */
  async function listed(branch: string): Promise<string> {
    const list = await call<GitWorktree[]>('git:getWorktrees', project);
    return list.find((w) => w.branch === branch)!.path;
  }

  it('status, diff, stage and a commit work in a worktree main listed', async () => {
    const wt = await listed('side');
    fs.writeFileSync(path.join(worktree, 'a.txt'), 'two\n');
    fs.writeFileSync(path.join(worktree, 'new.txt'), 'fresh\n');

    expect(await call<GitStatus>('git:getStatus', wt)).toMatchObject({ branch: 'side', modified: 1, untracked: 1 });
    expect(await call<string>('git:getDiff', wt, 'a.txt', 'working')).toContain('+two');
    expect(await call<string>('git:getDiff', wt, 'new.txt', 'untracked')).toContain('+fresh');

    await call('git:stageFile', wt, 'a.txt');
    expect(await call<GitFileEntry[]>('git:getFiles', wt)).toContainEqual({ path: 'a.txt', status: 'modified', area: 'staged' });

    // The app has no commit channel: the user or the CLI commits in the terminal.
    await git(worktree, 'commit', '-qm', 'side change');
    expect(await call<GitStatus>('git:getStatus', wt)).toMatchObject({ staged: 0, modified: 0, untracked: 1 });
  });

  it('the diff tab can check for and watch a file there, but not read it through fs', async () => {
    const wt = await listed('side');
    const file = `${wt}/a.txt`;
    expect(await call('fs:exists', file)).toBe(true);
    expect(await call('fs:exists', `${wt}/gone.txt`)).toBe(false);
    await call('fs:watchDir', wt);
    expect(watchDir).toHaveBeenCalledWith(path.resolve(wt));
    await call('fs:unwatchDir', wt);
    expect(unwatchDir).toHaveBeenCalledWith(path.resolve(wt));

    expect(await call('fs:readFile', file)).toMatchObject({ ok: false });
    expect(await call('fs:exists', path.join(base, 'project-sibling'))).toBe(false);
  });

  it('refuses the worktree until main has listed the project', async () => {
    await expect(call('git:getStatus', worktree)).rejects.toThrow(REFUSED);
    expect(await call('fs:exists', path.join(worktree, 'a.txt'))).toBe(false);
  });

  it('refuses a folder and a repository git did not list, and a folder inside or above a listed one', async () => {
    const wt = await listed('side');
    const plain = path.join(base, 'plain');
    const other = path.join(base, 'other');
    fs.mkdirSync(plain);
    fs.mkdirSync(other);
    fs.mkdirSync(path.join(worktree, 'sub'));
    await git(other, 'init', '-q');
    for (const outside of [plain, other, base, path.join(wt, 'sub'), `${worktree}-2`]) {
      await expect(call('git:getStatus', outside)).rejects.toThrow(REFUSED);
      await expect(call('git:discardFile', outside, 'x.txt', 'untracked')).rejects.toThrow(REFUSED);
    }
  });

  it('listing from an admitted worktree or from a repository inside the project admits nothing', async () => {
    const wt = await listed('side');
    const late = path.join(base, 'late');
    await git(project, 'worktree', 'add', '-q', '-b', 'late', late);
    await call('git:getWorktrees', wt);
    await expect(call('git:getStatus', late)).rejects.toThrow(REFUSED);

    const nested = path.join(project, 'nested');
    fs.mkdirSync(nested);
    await git(nested, 'init', '-q');
    await git(nested, '-c', 'user.email=t@example.com', '-c', 'user.name=T', 'commit', '-q', '--allow-empty', '-m', 'init');
    const nestedWt = path.join(base, 'nested-wt');
    await git(nested, 'worktree', 'add', '-q', '-b', 'n', nestedWt);
    await call('git:getWorktrees', nested);
    await expect(call('git:getStatus', nestedWt)).rejects.toThrow(REFUSED);
  });

  it('P1-17: a listed worktree in a CLI config folder, or the home folder, stays refused', async () => {
    const inConfig = path.join(home.dir, '.claude', 'wt');
    fs.mkdirSync(path.dirname(inConfig), { recursive: true });
    invalidateStateCache();
    openProjects(project);
    await git(project, 'worktree', 'add', '-q', '-b', 'config', inConfig);
    await expect(call('git:getStatus', await listed('config'))).rejects.toThrow(REFUSED);

    // A forged registration can name any folder that has a `.git` entry.
    const forged = path.join(project, '.git', 'worktrees', 'forged');
    fs.cpSync(path.join(project, '.git', 'worktrees', 'beside'), forged, { recursive: true });
    fs.writeFileSync(path.join(home.dir, '.git'), `gitdir: ${forged}\n`);
    fs.writeFileSync(path.join(forged, 'gitdir'), `${path.join(home.dir, '.git')}\n`);
    fs.writeFileSync(path.join(forged, 'HEAD'), 'ref: refs/heads/forged\n');
    await git(project, 'branch', 'forged');
    await expect(call('git:getStatus', await listed('forged'))).rejects.toThrow(REFUSED);
    fs.rmSync(path.join(home.dir, '.git'));
  });

  it('stops admitting a worktree once it is removed or its project is closed', async () => {
    const wt = await listed('side');
    await expect(call('git:getStatus', wt)).resolves.toMatchObject({ isGitRepo: true });

    openProjects();
    await expect(call('git:getStatus', wt)).rejects.toThrow(REFUSED);
    openProjects(project);
    await expect(call('git:getStatus', wt)).resolves.toMatchObject({ isGitRepo: true });

    await git(project, 'worktree', 'remove', worktree);
    fs.mkdirSync(worktree);
    await call('git:getWorktrees', project);
    await expect(call('git:getStatus', wt)).rejects.toThrow(REFUSED);
  });
});
