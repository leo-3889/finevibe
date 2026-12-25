import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { getGitFiles, getGitDiff, checkoutGitBranch, createGitBranch, gitDiscardFile, gitStageFile, gitUnstageFile } from './git-status';

function git(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd }, (err, stdout) => {
      if (err) reject(err);
      else resolve(stdout);
    });
  });
}

// Real temporary-repository tests. These intentionally do NOT mock
// child_process or fs so that Git's own -z porcelain output (raw, unquoted
// path bytes) is exercised end to end, including non-ASCII filenames that
// Git C-quotes in non -z mode.
// These suites spawn the real git binary per assertion. Alone the file needs
// ~5.8s/test; under the suite's 4 fork workers on Windows the 15s default is
// close enough to that to flip red with no regression, so the real-repository
// suites ask for their own ceiling instead of raising testTimeout for all files.
const REAL_REPO_TIMEOUT = 60_000;

describe('getGitFiles (real repository)', { timeout: REAL_REPO_TIMEOUT }, () => {
  let repoDir: string;

  beforeEach(async () => {
    repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-status-real-'));
    await git(repoDir, ['init', '-q']);
    await git(repoDir, ['config', 'core.quotePath', 'true']);
    await git(repoDir, ['config', 'user.email', 'test@example.com']);
    await git(repoDir, ['config', 'user.name', 'Test']);
  });

  afterEach(async () => {
    // Windows: Defender holds the just-written .git objects briefly, so a plain
  // recursive rm intermittently exits EBUSY and fails the file's teardown.
  await fs.promises.rm(repoDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  it('decodes a non-ASCII untracked filename and reads its diff', async () => {
    fs.writeFileSync(path.join(repoDir, 'café.txt'), 'cafe content\n');
    const files = await getGitFiles(repoDir);
    expect(files).toContainEqual({ path: 'café.txt', status: 'untracked', area: 'untracked' });
    const diff = await getGitDiff(repoDir, 'café.txt', 'untracked');
    expect(diff).toContain('cafe content');
    expect(diff).not.toContain('(unable to read file)');
  });

  it('round-trips a staged rename from status to diff', async () => {
    fs.writeFileSync(path.join(repoDir, 'a b.txt'), 'hello\n');
    await git(repoDir, ['add', 'a b.txt']);
    await git(repoDir, ['commit', '-qm', 'init']);
    await git(repoDir, ['mv', 'a b.txt', 'c d.txt']);
    const files = await getGitFiles(repoDir);
    expect(files).toContainEqual({ path: 'c d.txt', status: 'renamed', area: 'staged' });
    const diff = await getGitDiff(repoDir, 'c d.txt', 'staged');
    expect(diff).toContain('c d.txt');
    expect(diff).not.toContain('(no diff available)');
  });
});

// OPEN-250: git reads a pathspec as a pattern, so `[id].tsx` (a normal Next.js
// route file) also matched `i.tsx` and discarding one reverted the other.
describe('file names that look like patterns (real repository)', { timeout: REAL_REPO_TIMEOUT }, () => {
  let repoDir: string;
  const read = (name: string) => fs.readFileSync(path.join(repoDir, name), 'utf-8');

  beforeEach(async () => {
    repoDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'git-literal-real-')));
    await git(repoDir, ['init', '-q']);
    await git(repoDir, ['config', 'user.email', 'test@example.com']);
    await git(repoDir, ['config', 'user.name', 'Test']);
    await git(repoDir, ['config', 'core.autocrlf', 'false']);
    for (const name of ['[id].tsx', 'i.tsx']) fs.writeFileSync(path.join(repoDir, name), 'old\n');
    await git(repoDir, ['add', '.']);
    await git(repoDir, ['commit', '-qm', 'init']);
    for (const name of ['[id].tsx', 'i.tsx']) fs.writeFileSync(path.join(repoDir, name), `new ${name}\n`);
  });

  afterEach(async () => {
    await fs.promises.rm(repoDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  it('discards only the named file', async () => {
    await gitDiscardFile(repoDir, '[id].tsx', 'working');
    expect(read('[id].tsx')).toBe('old\n');
    expect(read('i.tsx')).toBe('new i.tsx\n');
  });

  it('diffs, stages and unstages only the named file', async () => {
    expect(await getGitDiff(repoDir, '[id].tsx', 'working')).not.toContain('new i.tsx');
    await gitStageFile(repoDir, '[id].tsx');
    const staged = async () => (await getGitFiles(repoDir)).filter((f) => f.area === 'staged').map((f) => f.path);
    expect(await staged()).toEqual(['[id].tsx']);
    await gitStageFile(repoDir, 'i.tsx');
    await gitUnstageFile(repoDir, '[id].tsx');
    expect(await staged()).toEqual(['i.tsx']);
  });
});

// Real git, because the gate delegates the ref rules to git itself: a mock
// proves the argv shape, only the real binary proves `check-ref-format
// --branch` accepts the names the panel offers and rejects the rest.
describe('branch checkout (real repository)', { timeout: REAL_REPO_TIMEOUT }, () => {
  let repoDir: string;
  const head = () => git(repoDir, ['rev-parse', '--abbrev-ref', 'HEAD']).then((s) => s.trim());

  beforeEach(async () => {
    repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-branch-real-'));
    await git(repoDir, ['init', '-q', '-b', 'main']);
    // CI runners ship a checkout with no git identity; `git commit` below
    // needs one (same convention as the other real-repo suites in this file).
    await git(repoDir, ['config', 'user.email', 'test@finevibe.dev']);
    await git(repoDir, ['config', 'user.name', 'FineVibe Test']);
    fs.writeFileSync(path.join(repoDir, 'a.txt'), 'committed\n');
    await git(repoDir, ['add', 'a.txt']);
    await git(repoDir, ['commit', '-qm', 'init']);
  });

  afterEach(async () => {
    // Windows: Defender holds the just-written .git objects briefly, so a plain
  // recursive rm intermittently exits EBUSY and fails the file's teardown.
  await fs.promises.rm(repoDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  it('creates a real branch and checks it back out', async () => {
    await createGitBranch(repoDir, 'feature/x');
    expect(await head()).toBe('feature/x');

    await checkoutGitBranch(repoDir, 'main');
    expect(await head()).toBe('main');

    await checkoutGitBranch(repoDir, 'feature/x');
    expect(await head()).toBe('feature/x');
  });

  it('refuses a checkout flag and leaves the working tree alone', async () => {
    // The whole point of the gate: `git checkout -f` force-discards, so a
    // renderer-sent '-f' must never reach git - and must not touch the file.
    fs.writeFileSync(path.join(repoDir, 'a.txt'), 'uncommitted work\n');

    await expect(checkoutGitBranch(repoDir, '-f')).rejects.toThrow(/Invalid branch name/);
    expect(fs.readFileSync(path.join(repoDir, 'a.txt'), 'utf-8')).toBe('uncommitted work\n');
    expect(await head()).toBe('main');
  });

  it('refuses a ref git itself refuses', async () => {
    await expect(createGitBranch(repoDir, 'feature..x')).rejects.toThrow(/Invalid branch name/);
    expect(await head()).toBe('main');
  });
});

// P1-17: the untracked discard is a real recursive delete. Real git proves
// the working-tree + untracked verification end to end: the root itself,
// ignored files, tracked content and non-repos must all survive, and the
// legit untracked file/folder discards must still work.
describe('gitDiscardFile (real repository)', { timeout: REAL_REPO_TIMEOUT }, () => {
  let repoDir: string;

  beforeEach(async () => {
    // Canonical path: git resolves --show-toplevel through symlinks; a CI
    // tmpdir spelled via a link (macOS /var -> /private/var, Windows 8.3
    // short names) would make the P1-17 root guard see a legit child as
    // outside the tree.
    repoDir = fs.realpathSync(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'finevibe-discard-')));
    await git(repoDir, ['init']);
    await git(repoDir, ['config', 'user.email', 'test@finevibe.dev']);
    await git(repoDir, ['config', 'user.name', 'FineVibe Test']);
    await fs.promises.mkdir(path.join(repoDir, 'src'));
    await fs.promises.writeFile(path.join(repoDir, 'src', 'index.ts'), 'export const a = 1;\n');
    await fs.promises.writeFile(path.join(repoDir, '.gitignore'), 'ignored.txt\n');
    await git(repoDir, ['add', '.']);
    await git(repoDir, ['commit', '-m', 'init']);
    await fs.promises.writeFile(path.join(repoDir, 'scratch.txt'), 'junk\n');
    await fs.promises.writeFile(path.join(repoDir, 'ignored.txt'), 'secret\n');
    await fs.promises.writeFile(path.join(repoDir, 'src', 'temp.ts'), 'tmp\n');
  });

  afterEach(async () => {
    // Windows: Defender holds the just-written .git objects briefly, so a plain
  // recursive rm intermittently exits EBUSY and fails the file's teardown.
  await fs.promises.rm(repoDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  it('discards a verified untracked file and leaves the repo intact', async () => {
    await gitDiscardFile(repoDir, 'scratch.txt', 'untracked');
    expect(fs.existsSync(path.join(repoDir, 'scratch.txt'))).toBe(false);
    expect(fs.existsSync(path.join(repoDir, 'src', 'index.ts'))).toBe(true);
  });

  it('discards a fully untracked directory', async () => {
    await fs.promises.mkdir(path.join(repoDir, 'e2e'));
    await fs.promises.writeFile(path.join(repoDir, 'e2e', 'a.spec.ts'), 'x');
    await gitDiscardFile(repoDir, 'e2e', 'untracked');
    expect(fs.existsSync(path.join(repoDir, 'e2e'))).toBe(false);
  });

  it('refuses to discard the tree root: an empty path deletes nothing', async () => {
    await expect(gitDiscardFile(repoDir, '', 'untracked')).rejects.toThrow();
    expect(fs.existsSync(path.join(repoDir, '.git'))).toBe(true);
    expect(fs.existsSync(path.join(repoDir, 'src', 'index.ts'))).toBe(true);
  });

  it('refuses a path that resolves to the working-tree root', async () => {
    await expect(gitDiscardFile(repoDir, '.', 'untracked')).rejects.toThrow();
    expect(fs.existsSync(path.join(repoDir, '.git'))).toBe(true);
  });

  it('refuses an untracked directory that holds an ignored file (OPEN-52)', async () => {
    await fs.promises.mkdir(path.join(repoDir, 'e2e'));
    await fs.promises.writeFile(path.join(repoDir, 'e2e', 'a.spec.ts'), 'x');
    await fs.promises.writeFile(path.join(repoDir, 'e2e', 'ignored.txt'), 'secret\n');
    await expect(gitDiscardFile(repoDir, 'e2e', 'untracked')).rejects.toThrow(/git-ignored/);
    expect(fs.existsSync(path.join(repoDir, 'e2e', 'ignored.txt'))).toBe(true);
    expect(fs.existsSync(path.join(repoDir, 'e2e', 'a.spec.ts'))).toBe(true);
  });

  it('refuses an ignored file git reports nowhere', async () => {
    await expect(gitDiscardFile(repoDir, 'ignored.txt', 'untracked')).rejects.toThrow();
    expect(fs.existsSync(path.join(repoDir, 'ignored.txt'))).toBe(true);
  });

  it('refuses a tracked file routed through the untracked area', async () => {
    await expect(gitDiscardFile(repoDir, 'src/index.ts', 'untracked')).rejects.toThrow();
    expect(fs.existsSync(path.join(repoDir, 'src', 'index.ts'))).toBe(true);
  });

  it('refuses a directory that carries tracked files', async () => {
    await expect(gitDiscardFile(repoDir, 'src', 'untracked')).rejects.toThrow();
    expect(fs.existsSync(path.join(repoDir, 'src', 'index.ts'))).toBe(true);
    expect(fs.existsSync(path.join(repoDir, 'src', 'temp.ts'))).toBe(true);
  });

  it('refuses any discard in a non-repo directory (the ~/.claude chain)', async () => {
    const outside = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'finevibe-norepo-'));
    try {
      await fs.promises.writeFile(path.join(outside, 'settings.json'), '{}');
      await expect(gitDiscardFile(outside, '', 'untracked')).rejects.toThrow();
      await expect(gitDiscardFile(outside, 'settings.json', 'untracked')).rejects.toThrow();
      expect(fs.existsSync(path.join(outside, 'settings.json'))).toBe(true);
    } finally {
      await fs.promises.rm(outside, { recursive: true, force: true });
    }
  });
});
