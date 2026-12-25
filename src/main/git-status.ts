import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { GitWorktree, GitFileEntry } from '../shared/types';
import { canonicalPath } from './fs-utils';
import { getFullPathAsync } from './pty-manager';
import { isMac, isWin, whichCmd } from './platform';

export type { GitWorktree, GitFileEntry } from '../shared/types';


// C5G-05: mirror C3M-02 — the 1 MiB child_process default ENOBUFS'd on huge
// repos (`git status` porcelain over tens of thousands of paths). Generous
// bound so a big working tree reads fully instead of collapsing to NOT_A_REPO.
const GIT_STATUS_MAX_BUFFER = 8 * 1024 * 1024;

// GIT-BINARY: every spawn in this module used a bare 'git' on the inherited
// GUI PATH. A Dock-launched macOS app gets launchd's PATH (no
// /opt/homebrew/bin), and Nix/conda installs are equally invisible on Linux:
// the spawn ENOENTed and getGitStatus mapped it to NOT_A_REPO — a healthy
// repo reads as "not a git repo" and the git panel silently dies. Resolution
// install-candidate probe: per-OS install candidates first, then a
// `which`/`where` probe fed the login-shell PATH from pty-manager, then the
// plain name. The first candidate that answers `git --version` wins. The
// probe is async and cached; spawns use the cached path (sync fallback
// 'git') while it runs, so nothing blocks on it.
const GIT_PROBE_TIMEOUT_MS = 3000;

/** Install locations checked before any PATH probe, most canonical first. */
export function gitCandidatePaths(): string[] {
  const home = os.homedir();
  if (isWin) {
    return [
      path.join('C:\\Program Files\\Git', 'cmd', 'git.exe'),
      path.join('C:\\Program Files (x86)\\Git', 'cmd', 'git.exe'),
      path.join('C:\\Program Files\\Git', 'bin', 'git.exe'),
      path.join(home, 'AppData', 'Local', 'Programs', 'Git', 'cmd', 'git.exe'),
      path.join(home, 'scoop', 'shims', 'git.exe'),
    ];
  }
  return [
    '/usr/bin/git',
    '/usr/local/bin/git',
    '/opt/homebrew/bin/git',
    '/usr/local/git/bin/git',
    path.join(home, '.local', 'bin', 'git'),
  ];
}

let gitBinaryCache: string | null = null;
let gitProbe: Promise<string> | null = null;

async function probeGit(binary: string): Promise<string | null> {
  // Async twin on purpose: the first git call of a launch lands while the window
  // paints, and the sync one would block main on a PowerShell / login-shell spawn.
  const env = { ...process.env, PATH: await getFullPathAsync() };
  const { promise, resolve } = Promise.withResolvers<string | null>();
  execFile(
    binary,
    ['--version'],
    { timeout: GIT_PROBE_TIMEOUT_MS, env, windowsHide: true },
    (err, stdout) => resolve(err ? null : stdout),
  );
  return promise;
}

async function probeGitBinary(): Promise<string> {
  for (const candidate of gitCandidatePaths()) {
    let exists = false;
    try {
      exists = fs.existsSync(candidate);
    } catch {
      // An unreadable candidate path is simply not a hit.
    }
    if (!exists) continue;
    if ((await probeGit(candidate)) !== null) {
      gitBinaryCache = candidate;
      return candidate;
    }
  }
  // PATH-widened probe (same pattern as resolve-binary): resolve the name
  // through the login-shell PATH, then validate the resolved path answers.
  // `where` on Windows can print several hits — the first wins.
  try {
    const env = { ...process.env, PATH: await getFullPathAsync() };
    const { promise, resolve, reject } = Promise.withResolvers<string>();
    execFile(
      whichCmd,
      [isWin ? 'git.exe' : 'git'],
      { env, timeout: GIT_PROBE_TIMEOUT_MS, windowsHide: true },
      (err, stdout) => (err ? reject(err) : resolve(stdout.trim().split('\n')[0].trim())),
    );
    const found = await promise;
    if (found && (await probeGit(found)) !== null) {
      gitBinaryCache = found;
      return found;
    }
  } catch {
    // Probe miss (not found / timeout) — fall through to the plain name.
  }
  // Plain name last: the inherited PATH may still resolve it.
  if ((await probeGit('git')) !== null) {
    gitBinaryCache = 'git';
    return 'git';
  }
  // Nothing answered: every spawn will ENOENT, and the ENOENT mapping
  // (gitNotFound / GIT_NOT_FOUND) surfaces the diagnosis to the panel.
  console.warn(
    '[git-status] GIT_NOT_FOUND: no git executable found (checked install candidates, login-shell PATH, inherited PATH); the git panel reports repositories as unavailable until git is installed'
  );
  gitBinaryCache = 'git';
  return 'git';
}

/** Fire the cached probe (no-op after the first call). Spawns never await it. */
export function ensureGitProbe(): void {
  if (!gitProbe) gitProbe = probeGitBinary();
}

/** The probed git path once resolved; the plain name while the probe runs. */
export function gitBinaryPath(): string {
  return gitBinaryCache ?? 'git';
}

/** Awaitable probe result (tests, diagnostics). */
export async function getGitBinary(): Promise<string> {
  ensureGitProbe();
  return gitProbe as Promise<string>;
}

/** Every git spawn site: kick the probe, use the cached binary. */
function gitBinary(): string {
  ensureGitProbe();
  return gitBinaryCache ?? 'git';
}

/** Spawn ENOENT (no git binary), distinct from git's own exit-code failures. */
function isSpawnMissing(err: unknown): boolean {
  return (err as NodeJS.ErrnoException).code === 'ENOENT';
}

/** The listing was cut off: past maxBuffer, or killed at the timeout. What git
 * printed so far is a fragment, so its counts mean nothing. Async execFile
 * reports maxBuffer as ERR_CHILD_PROCESS_STDIO_MAXBUFFER; ENOBUFS is the sync
 * spelling. */
function isCutOff(err: unknown): boolean {
  const { code, killed } = err as { code?: unknown; killed?: boolean };
  return killed === true || code === 'ENOBUFS' || code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
}

/** Argv for a command that names files. Without --literal-pathspecs git reads a
 * file name as a pattern: `[id].tsx` also matches `i.tsx`, so discarding one
 * file reverted the other. */
function perFile(...args: string[]): string[] {
  return ['--literal-pathspecs', ...args];
}

function gitNotFoundFailure(): Error {
  const err = new Error('git executable not found (GIT_NOT_FOUND): install git, then restart the app');
  (err as NodeJS.ErrnoException).code = 'GIT_NOT_FOUND';
  return err;
}

/** CRLF/CR → LF: renderer viewers split content on LF only (white-space:pre
 * renders a trailing \r as a second, visibly empty line per source line). */
function normalizeNewlines(content: string): string {
  return content.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

export function resetGitBinaryCacheForTesting(): void {
  gitBinaryCache = null;
  gitProbe = null;
}

/** Tests prime the cache so spawn sites never fire the probe's execFile. */
export function primeGitBinaryForTesting(binary: string): void {
  gitBinaryCache = binary;
  gitProbe = Promise.resolve(binary);
}
export interface GitStatus {
  isGitRepo: boolean;
  branch: string | null;
  ahead: number;
  behind: number;
  staged: number;
  modified: number;
  untracked: number;
  conflicted: number;
  /** C5G-05: the listing was cut off (maxBuffer or timeout), counts unusable. */
  errored?: boolean;
  /** GIT_NOT_FOUND: the `git` spawn ENOENTed — no git binary is reachable
   * (git not installed, or a GUI-launched app whose PATH misses the install).
   * Distinct from NOT_A_REPO so the git panel can say "git not found"
   * instead of silently reading the folder as a clean non-repo. */
  gitNotFound?: boolean;
}

const NOT_A_REPO: GitStatus = {
  isGitRepo: false,
  branch: null,
  ahead: 0,
  behind: 0,
  staged: 0,
  modified: 0,
  untracked: 0,
  conflicted: 0,
};
export { NOT_A_REPO };

/** Pure porcelain-v2 branch-section parser (shared by the local sink and the remote sibling, R2 gitOn). */
export function parseStatusOutput(stdout: string): GitStatus {
  let branch: string | null = null;
  let ahead = 0;
  let behind = 0;
  let staged = 0;
  let modified = 0;
  let untracked = 0;
  let conflicted = 0;

  for (const line of stdout.split('\n')) {
    if (line.startsWith('# branch.head ')) {
      branch = line.slice('# branch.head '.length);
    } else if (line.startsWith('# branch.ab ')) {
      const match = line.match(/\+(\d+) -(\d+)/);
      if (match) {
        ahead = parseInt(match[1], 10);
        behind = parseInt(match[2], 10);
      }
    } else if (line.startsWith('1 ') || line.startsWith('2 ')) {
      // Ordinary/rename entries: XY field is at index 2 (after the type char and space)
      const xy = line.split(' ')[1];
      if (xy && xy.length >= 2) {
        const x = xy[0]; // staged
        const y = xy[1]; // working tree
        if (x !== '.') staged++;
        if (y !== '.') modified++;
      }
    } else if (line.startsWith('u ')) {
      conflicted++;
    } else if (line.startsWith('? ')) {
      untracked++;
    }
  }

  return { isGitRepo: true, branch, ahead, behind, staged, modified, untracked, conflicted };
}

export function getGitStatus(cwd: string): Promise<GitStatus> {
  return new Promise((resolve) => {
    execFile(
      gitBinary(),
      ['status', '--porcelain=v2', '--branch', '--untracked-files=all'],
      { cwd, timeout: 5000, maxBuffer: GIT_STATUS_MAX_BUFFER },
      (err, stdout) => {
        if (err) {
          // C5G-05: a cut-off listing is not a "not a repo" error. Reporting
          // NOT_A_REPO made a huge or slow repo read as a clean tree — the bar
          // vanished and the panel showed "No changes". Flag it distinctly so
          // the renderer surfaces a message; `isGitRepo` stays true so the bar
          // doesn't disappear.
          if (isCutOff(err)) {
            resolve({ ...NOT_A_REPO, isGitRepo: true, errored: true });
            return;
          }
          if (isSpawnMissing(err)) {
            // Spawn ENOENT (no git binary) is not "this folder is not a
            // repo". Map it to a distinct GIT_NOT_FOUND diagnostic — the
            // Dock-launched-macOS / Nix-Linux failure shape where the panel
            // used to die silently.
            resolve({ ...NOT_A_REPO, gitNotFound: true });
            return;
          }
          resolve(NOT_A_REPO);
          return;
        }

        resolve(parseStatusOutput(stdout));
      }
    );
  });
}

const DIFF_CUT_OFF_NOTE = '(diff cut off here: too large or too slow to show in full)';

export function getGitDiff(cwd: string, filePath: string, area: string): Promise<string> {
  if (area === 'untracked') return readUntrackedDiff(path.join(cwd, filePath), filePath);
  return new Promise((resolve) => {

    const args = area === 'staged'
      ? perFile('diff', '--cached', '--', filePath)
      : perFile('diff', '--', filePath);

    execFile(
      gitBinary(),
      args,
      { cwd, timeout: 10000, maxBuffer: 1024 * 1024 },
      (err, stdout) => {
        if (err && !stdout) {
          resolve('(no diff available)');
          return;
        }
        // A cut-off diff looks complete to the reader; say that it is not.
        resolve(err && isCutOff(err) ? `${stdout}\n${DIFF_CUT_OFF_NOTE}` : stdout);
      }
    );
  });
}

function xyToStatus(ch: string): 'added' | 'modified' | 'deleted' | 'renamed' {
  switch (ch) {
    case 'A': return 'added';
    case 'D': return 'deleted';
    case 'R': return 'renamed';
    default: return 'modified';
  }
}

/** Porcelain-v2 metadata has a fixed field count; filenames may contain spaces. */
function pathAfterFields(line: string, fieldCount: number): string | null {
  let cursor = 0;
  for (let i = 0; i < fieldCount; i++) {
    cursor = line.indexOf(' ', cursor);
    if (cursor < 0) return null;
    cursor++;
  }
  return line.slice(cursor) || null;
}

/** Pure porcelain-v2 -z record parser (shared by the local sink and the remote sibling, R2 gitOn). */
export function parseFilesOutput(stdout: string): GitFileEntry[] {
  const entries: GitFileEntry[] = [];
  // -z output is NUL-terminated; paths are raw bytes, never C-quoted.
  // A rename record is followed by a separate NUL chunk holding the
  // original path, which is informational and not part of GitFileEntry.
  const records = stdout.split('\0');

  for (let i = 0; i < records.length; i++) {
    const record = records[i];
    if (record.startsWith('1 ') || record.startsWith('2 ')) {
      const xy = record.slice(2, 4);
      // Type 2 (rename) has 9 fields before the current path; type 1 has 8.
      const path = pathAfterFields(record, record.startsWith('2 ') ? 9 : 8);
      if (record.startsWith('2 ')) {
        i++; // skip the original-path chunk
      }
      if (path && xy.length >= 2) {
        const x = xy[0]; // staged
        const y = xy[1]; // working tree
        if (x !== '.') {
          entries.push({ path, status: xyToStatus(x), area: 'staged' });
        }
        if (y !== '.') {
          entries.push({ path, status: xyToStatus(y), area: 'working' });
        }
      }
    } else if (record.startsWith('u ')) {
      // Unmerged entry
      const path = pathAfterFields(record, 10);
      if (path) entries.push({ path, status: 'conflicted', area: 'conflicted' });
    } else if (record.startsWith('? ')) {
      const path = record.slice(2);
      if (path) entries.push({ path, status: 'untracked', area: 'untracked' });
    }
  }
  return entries;
}

export function getGitFiles(cwd: string): Promise<GitFileEntry[]> {
  return new Promise((resolve, reject) => {
    execFile(
      gitBinary(),
      ['status', '--porcelain=v2', '-z', '--untracked-files=all'],
      { cwd, timeout: 5000, maxBuffer: GIT_STATUS_MAX_BUFFER },
      (err, stdout) => {
        if (err) {
          // OPEN-134: a cut-off listing (huge or slow tree) and spawn ENOENT
          // (no git binary) used to resolve [], indistinguishable from a clean
          // tree — the git panel showed no changes and lead-review composed a
          // digest of nothing. Reject with the same diagnostic codes getGitStatus
          // surfaces; git's own failures (not a repo) still resolve [].
          if (isCutOff(err)) {
            reject(Object.assign(new Error('git status listing cut off (ENOBUFS): tree too large or too slow to enumerate'), { code: 'ENOBUFS' }));
            return;
          }
          if (isSpawnMissing(err)) {
            reject(gitNotFoundFailure());
            return;
          }
          resolve([]);
          return;
        }
        resolve(parseFilesOutput(stdout));
      }
    );
  });
}

function execGit(cwd: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(gitBinary(), args, { cwd, timeout: 5000 }, (err) => {
      if (err) reject(isSpawnMissing(err) ? gitNotFoundFailure() : err);
      else resolve();
    });
  });
}

function execGitWithOutput(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(gitBinary(), args, { cwd, timeout: 5000, maxBuffer: 1024 * 1024 }, (err, stdout) => {
      if (err) reject(isSpawnMissing(err) ? gitNotFoundFailure() : err);
      else resolve(stdout);
    });
  });
}

export interface GitBranch {
  name: string;
  current: boolean;
}

/** Pure `branch --list` parser (shared by the local sink and the remote sibling, R2 gitOn). */
export function parseBranchOutput(stdout: string): GitBranch[] {
  const branches: GitBranch[] = [];
  for (const line of stdout.split('\n')) {
    const trimmed = line.trimEnd();
    if (!trimmed) continue;
    const current = trimmed.startsWith('* ');
    const name = trimmed.slice(2);
    // Skip detached HEAD entries like "(HEAD detached at ...)"
    if (name.startsWith('(')) continue;
    branches.push({ name, current });
  }
  return branches;
}

export async function listGitBranches(cwd: string): Promise<GitBranch[]> {
  const stdout = await execGitWithOutput(cwd, ['branch', '--list']);
  return parseBranchOutput(stdout);
}

/**
 * `branch` arrives from the renderer (`git:checkoutBranch`, `git:createBranch`)
 * and becomes a `git checkout` argv entry. A leading `-` is parsed as a
 * checkout flag, not a rev — `-f` force-discards the working tree — so reject
 * it before exec, then let git validate the ref itself. `--branch` is the
 * variant that accepts a single-segment name like `main`; it rejects the rest
 * of the shapes that break checkout (`..`, `~`, `^`, `:`, `@{`, control
 * chars, trailing `.`/`/`, `.lock`). execFile argv, no shell.
 */
async function requireValidBranch(cwd: string, branch: string): Promise<void> {
  if (typeof branch !== 'string' || branch === '' || branch.startsWith('-')) {
    throw new Error(`Invalid branch name: ${JSON.stringify(branch)}`);
  }
  try {
    await execGit(cwd, ['check-ref-format', '--branch', branch]);
  } catch {
    throw new Error(`Invalid branch name: ${JSON.stringify(branch)}`);
  }
}

export async function checkoutGitBranch(cwd: string, branch: string): Promise<void> {
  await requireValidBranch(cwd, branch);
  await execGit(cwd, ['checkout', branch]);
}

export async function createGitBranch(cwd: string, branch: string): Promise<void> {
  await requireValidBranch(cwd, branch);
  await execGit(cwd, ['checkout', '-b', branch]);
}

export function gitStageFile(cwd: string, filePath: string): Promise<void> {
  return execGit(cwd, perFile('add', '--', filePath));
}

export function gitUnstageFile(cwd: string, filePath: string): Promise<void> {
  return execGit(cwd, perFile('reset', 'HEAD', '--', filePath));
}

/** P1-17: the untracked branch is a real recursive delete, so every
 * discard proves its bounds before anything is removed: the cwd is inside
 * a git WORKING TREE (`rev-parse --show-toplevel` — a watched CLI config
 * dir is not one), the target is a non-empty path strictly inside the tree
 * (discarding the whole tree is never a single-file operation), and for
 * untracked discards git itself reports untracked content at the path, no
 * tracked content and no ignored content — every file the delete would take
 * with it is verified individually by git's own listing (OPEN-52: the
 * `--exclude-standard` listing alone hides ignored files). */
export async function gitDiscardFile(cwd: string, filePath: string, area: GitFileEntry['area']): Promise<void> {
  if (typeof filePath !== 'string' || filePath.trim() === '') {
    throw new Error('Refusing to discard an empty path');
  }
  const toplevel = (await execGitWithOutput(cwd, ['rev-parse', '--show-toplevel'])).trim();
  if (toplevel === '') throw new Error('Not inside a git working tree');
  // Both sides of the compare come from the CALLER's cwd spelling — one
  // spawn environment, so `path.relative` is exact on every OS. git's
  // --show-toplevel stays only as proof this is a working tree: its
  // spelling can diverge from the cwd's for the SAME directory (Windows
  // spells temp paths in 8.3 form, fs.realpathSync returns them as-opened,
  // and git expands them — a cross-source string compare then reads a
  // legit child as "outside the repository root"; CI runners do exactly
  // this). Resolve each cwd-derived side to its deepest existing ancestor
  // (the target itself may not exist yet on the tracked-restore branch).
  // Escapes through symlinked ancestors become real '..' segments here, so
  // the guard gets STRICTER, never laxer.
  // `target` keeps the caller spelling: it is the rm() operand.
  const target = path.join(cwd, filePath);
  const treeRoot = canonicalPath(path.resolve(cwd));
  const rel = path.relative(treeRoot, canonicalPath(path.resolve(target)));
  if (rel === '' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`Refusing to discard ${JSON.stringify(filePath)}: at or outside the repository root`);
  }
  if (area !== 'untracked') return execGit(cwd, perFile('checkout', '--', filePath));
  // Git-slash pathspec: entry.path arrives in git's own spelling, and a
  // native backslash would read as a pathspec escape.
  const pathspec = filePath.split(path.sep).join('/');
  const untracked = (await execGitWithOutput(cwd, perFile('ls-files', '--others', '--exclude-standard', '--', pathspec))).trim();
  if (untracked === '') {
    throw new Error(`Refusing to discard ${JSON.stringify(filePath)}: git reports no untracked file there`);
  }
  const tracked = (await execGitWithOutput(cwd, perFile('ls-files', '--', pathspec))).trim();
  if (tracked !== '') {
    throw new Error(`Refusing to discard ${JSON.stringify(filePath)}: it carries tracked files`);
  }
  // `--exclude-standard` above hides IGNORED files, so an untracked folder
  // holding an ignored `.env`, `node_modules/` or build output passes both
  // listings while the recursive rm below would take that content too. A
  // discard only ever deletes what git listed: ignored content refuses.
  const ignored = (await execGitWithOutput(cwd, perFile('ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '--', pathspec))).trim();
  if (ignored !== '') {
    throw new Error(`Refusing to discard ${JSON.stringify(filePath)}: it holds git-ignored files (${ignored.split('\n')[0]}${ignored.includes('\n') ? ', ...' : ''}); delete them yourself first`);
  }
  try {
    await fs.promises.rm(target, { recursive: true, force: true });
  } catch (err) {
    // Windows polish: a read-only target (file attribute, AV handle) fails
    // rm with EPERM; EBUSY is a transient lock. Clear the read-only bit and
    // retry once before surfacing the failure.
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'EPERM' && code !== 'EBUSY') throw err;
    try {
      const st = await fs.promises.stat(target);
      await fs.promises.chmod(target, st.mode | 0o600);
    } catch {
      // Best-effort: a chmod that fails (AV lock, exotic FS) must not mask
      // the rm retry below — its outcome is the one the caller sees.
    }
    await fs.promises.rm(target, { recursive: true, force: true });
  }
}

/**
 * Pure `worktree list --porcelain` block parser. `normalizePath` lets the
 * local sink canonicalize macOS symlinked paths (C5G-10) while the remote
 * sibling keeps the host's spelling verbatim (R2: no local fs call touches
 * a remote path).
 */
export function parseWorktreeOutput(
  stdout: string,
  normalizePath: (p: string) => string = (p) => p,
): GitWorktree[] {
  const worktrees: GitWorktree[] = [];
  const blocks = stdout.split('\n\n');

  for (const block of blocks) {
    const lines = block.trim().split('\n');
    if (lines.length === 0 || !lines[0]) continue;

    let path = '';
    let head = '';
    let branch: string | null = null;
    let isBare = false;

    for (const line of lines) {
      if (line.startsWith('worktree ')) {
        path = line.slice('worktree '.length);
      } else if (line.startsWith('HEAD ')) {
        head = line.slice('HEAD '.length);
      } else if (line.startsWith('branch ')) {
        const ref = line.slice('branch '.length);
        branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref;
      } else if (line === 'bare') {
        isBare = true;
      } else if (line === 'detached') {
        branch = null;
      }
    }

    if (path) {
      worktrees.push({ path: normalizePath(path), head, branch, isBare });
    }
  }
  return worktrees;
}

export function getGitWorktrees(cwd: string): Promise<GitWorktree[]> {
  return new Promise((resolve) => {
    execFile(
      gitBinary(),
      ['worktree', 'list', '--porcelain'],
      { cwd, timeout: 5000 },
      (err, stdout) => {
        if (err) {
          resolve([]);
          return;
        }
        // C5G-10: macOS lsof returns symlink-resolved cwd (/private/tmp...);
        // canonicalize both sides so the renderer's prefix match hits /tmp worktrees.
        resolve(parseWorktreeOutput(stdout, isMac ? canonicalPath : (p) => p));
      }
    );
  });
}

/** Pure remote-URL normalizer: SSH git@host:owner/repo.git → https://host/owner/repo. */
export function normalizeRemoteUrl(raw: string): string | null {
  const trimmed = raw.trim();
  // Normalize SSH (git@github.com:owner/repo.git) to HTTPS
  const ssh = trimmed.match(/^git@([^:]+):(.+?)(?:\.git)?$/);
  if (ssh) return `https://${ssh[1]}/${ssh[2]}`;
  // Strip trailing .git from HTTPS URLs
  return trimmed.replace(/\.git$/, '') || null;
}

export function getGitRemoteUrl(cwd: string): Promise<string | null> {
  return new Promise((resolve) => {
    // P2-24: every sibling execFile in this module bounds the spawn with
    // timeout: 5000; a hung `git remote get-url` (credential prompt, dead
    // network mount) used to pin the renderer's repo-detection promise
    // forever. The failure shape is unchanged: err (incl. ETIMEDOUT) → null.
    execFile(gitBinary(), ['remote', 'get-url', 'origin'], { cwd, timeout: 5000 }, (err, stdout) => {
      if (err) { resolve(null); return; }
      resolve(normalizeRemoteUrl(stdout));
    });
  });
}

// Bound both disk input and expanded diff output, even if a file grows during the read.
async function readUntrackedDiff(fullPath: string, filePath: string): Promise<string> {
  const limit = 256 * 1024;
  let handle: fs.promises.FileHandle | undefined;
  try {
    handle = await fs.promises.open(fullPath, 'r');
    if ((await handle.stat()).size > limit) return '(file too large to preview; limit 256 KiB)';
    const buffer = Buffer.alloc(limit + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length > limit) return '(file too large to preview; limit 256 KiB)';
    return formatUntrackedDiff(buffer.subarray(0, length).toString('utf8'), filePath);
  } catch { return '(unable to read file)'; }
  finally { await handle?.close().catch(() => {}); }
}

/** Pure untracked-file diff body (shared with the remote sibling, R2 gitOn). */
export function formatUntrackedDiff(raw: string, filePath: string): string {
  if (raw.includes('\u0000')) return '(binary file; no text preview)';
  // CRLF/CR → LF before counting: the renderer splits rendered content on
  // LF only, so the hunk header must count the lines the viewer shows.
  const lines = normalizeNewlines(raw).split('\n');
  if (lines.length > 5000) return '(too many lines to preview; limit 5,000 lines)';
  return '--- /dev/null\n+++ b/' + filePath + '\n@@ -0,0 +1,' + lines.length + ' @@\n' + lines.map(line => '+' + line).join('\n');
}
