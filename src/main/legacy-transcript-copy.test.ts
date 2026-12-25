import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

vi.mock('electron', () => ({ app: { getPath: () => os.tmpdir() } }));

import {
  piSessionFolderName,
  piStoreFolderFor,
  copyLegacyTranscriptSync,
  copyLegacyLaunchTranscripts,
  isLaunchDirCopied,
  launchDirCopiedFiles,
  findLegacyTranscriptInUnmarkedDirs,
  MAX_SUBAGENT_RUN_FILES,
  STORE_COPY_MARKER,
} from './legacy-transcript-copy';

let root: string;
let agentDir: string;
let base: string;
let cwd: string;

const OLD_MTIME = new Date('2026-11-01T10:00:00Z');

/** Write a legacy transcript (header + one message) into a launch dir. */
function legacy(uiId: string, id: string, opts: { cwd?: string | null; meta?: boolean; name?: string } = {}): string {
  const dir = path.join(base, uiId);
  fs.mkdirSync(dir, { recursive: true });
  if (opts.meta !== false) {
    fs.writeFileSync(path.join(dir, '.finevibe.json'), JSON.stringify({ providerId: 'pi-bolt', cwd, createdAt: '2026-11-01T10:00:00Z' }));
  }
  const header: Record<string, unknown> = { type: 'session', version: 3, id, timestamp: '2026-11-01T10:00:00Z' };
  if (opts.cwd !== null) header.cwd = opts.cwd ?? cwd;
  const file = path.join(dir, opts.name ?? `2026-11-01T10-00-00-000Z_${id}.jsonl`);
  fs.writeFileSync(file, `${JSON.stringify(header)}\n{"type":"message","message":{"role":"user","content":"hi"}}\n`);
  fs.utimesSync(file, OLD_MTIME, OLD_MTIME);
  return file;
}

const storeFolder = (): string => path.join(agentDir, 'sessions', piSessionFolderName(cwd));

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'fv-p4-'));
  agentDir = path.join(root, 'agent');
  base = path.join(root, 'pi-bolt-sessions');
  cwd = path.join(root, 'proj');
  fs.mkdirSync(cwd, { recursive: true });
  vi.stubEnv('PI_CODING_AGENT_SESSION_DIR', '');
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
}, 180_000);

describe('piSessionFolderName (pi 1.7.0 getDefaultSessionDirPath)', () => {
  it('encodes a Windows path: drive colon and backslashes become dashes', () => {
    expect(piSessionFolderName('C:\\Users\\me\\my proj')).toBe('--C--Users-me-my proj--');
  });

  it('encodes a POSIX path without its leading slash', () => {
    expect(piSessionFolderName('/home/me/proj')).toBe('--home-me-proj--');
  });
});

describe('piStoreFolderFor', () => {
  it('uses the per-cwd store folder by default', () => {
    expect(piStoreFolderFor(agentDir, cwd, true)).toBe(storeFolder());
  });

  it("uses the user's PI_CODING_AGENT_SESSION_DIR override as a flat folder", () => {
    const override = path.join(root, 'mine');
    vi.stubEnv('PI_CODING_AGENT_SESSION_DIR', override);
    expect(piStoreFolderFor(agentDir, cwd, true)).toBe(override);
  });
});

describe('copyLegacyTranscriptSync', () => {
  it('copies into the store folder, keeps the source and its mtime, leaves no partial file', () => {
    const src = legacy('ui-1', 'abc');
    const dest = copyLegacyTranscriptSync(src, agentDir, true);
    expect(dest).toBe(path.join(storeFolder(), path.basename(src)));
    expect(fs.readFileSync(dest!, 'utf8')).toBe(fs.readFileSync(src, 'utf8'));
    expect(fs.existsSync(src)).toBe(true);
    expect(Math.abs(fs.statSync(dest!).mtimeMs - OLD_MTIME.getTime())).toBeLessThan(2000);
    expect(fs.readdirSync(storeFolder()).filter((f) => f.endsWith('.partial'))).toEqual([]);
  });

  it('returns the existing store file when the id is already there, without overwriting it', () => {
    const src = legacy('ui-1', 'abc');
    fs.mkdirSync(storeFolder(), { recursive: true });
    const existing = path.join(storeFolder(), 'other-ts_abc.jsonl');
    const content = `${JSON.stringify({ type: 'session', id: 'abc', cwd })}\n{"newer":true}\n`;
    fs.writeFileSync(existing, content);
    expect(copyLegacyTranscriptSync(src, agentDir, true)).toBe(existing);
    expect(fs.readFileSync(existing, 'utf8')).toBe(content);
    expect(fs.readdirSync(storeFolder())).toEqual(['other-ts_abc.jsonl']);
  });

  it('refuses a transcript with no cwd in its header', () => {
    const src = legacy('ui-1', 'abc', { cwd: null });
    expect(copyLegacyTranscriptSync(src, agentDir, true)).toBeNull();
    expect(fs.existsSync(path.join(agentDir, 'sessions'))).toBe(false);
  });

  it('names a non-conforming legacy file <ts>_<id>.jsonl so the CLI finds it by id', () => {
    const src = legacy('ui-1', 'abc', { name: 'weird.jsonl' });
    const dest = copyLegacyTranscriptSync(src, agentDir, true)!;
    expect(path.basename(dest)).toMatch(/_abc\.jsonl$/);
  });
});

describe('copyLegacyLaunchTranscripts', () => {
  it('copies every launch dir, marks each, and a second pass copies nothing', async () => {
    legacy('ui-1', 'a1');
    legacy('ui-2', 'b1');
    legacy('ui-2', 'b2');
    fs.mkdirSync(path.join(base, 'ui-empty'));

    const first = await copyLegacyLaunchTranscripts(base, () => agentDir, true);
    expect(first).toEqual({ dirs: 2, copied: 3, pending: 0 });
    expect(fs.readdirSync(storeFolder()).sort()).toHaveLength(3);
    expect(isLaunchDirCopied(path.join(base, 'ui-1'))).toBe(true);
    expect(isLaunchDirCopied(path.join(base, 'ui-2'))).toBe(true);
    expect(isLaunchDirCopied(path.join(base, 'ui-empty'))).toBe(false);
    const marker = JSON.parse(fs.readFileSync(path.join(base, 'ui-2', STORE_COPY_MARKER), 'utf8'));
    expect(marker.complete).toBe(true);
    expect(Object.keys(marker.files)).toHaveLength(2);

    const second = await copyLegacyLaunchTranscripts(base, () => agentDir, true);
    expect(second).toEqual({ dirs: 0, copied: 0, pending: 0 });
  });

  it('marks a dir whose transcript is already in the store without copying it again', async () => {
    const src = legacy('ui-1', 'a1');
    copyLegacyTranscriptSync(src, agentDir, true);
    expect(await copyLegacyLaunchTranscripts(base, () => agentDir, true)).toEqual({ dirs: 1, copied: 0, pending: 0 });
    expect(isLaunchDirCopied(path.join(base, 'ui-1'))).toBe(true);
  });

  it('leaves a dir without a sidecar unmarked: its profile is unknown', async () => {
    legacy('ui-1', 'a1', { meta: false });
    expect(await copyLegacyLaunchTranscripts(base, () => agentDir, true)).toEqual({ dirs: 0, copied: 0, pending: 0 });
    expect(isLaunchDirCopied(path.join(base, 'ui-1'))).toBe(false);
    expect(fs.existsSync(path.join(agentDir, 'sessions'))).toBe(false);
  });

  it('uses the agent dir of the sidecar profile', async () => {
    const dir = path.dirname(legacy('ui-1', 'a1'));
    const profile = path.join(root, 'profile-agent');
    fs.writeFileSync(path.join(dir, '.finevibe.json'), JSON.stringify({ providerId: 'pi', cwd, configDir: profile, createdAt: 'x' }));
    await copyLegacyLaunchTranscripts(base, (configDir) => configDir ?? agentDir, true);
    expect(fs.readdirSync(path.join(profile, 'sessions', piSessionFolderName(cwd)))).toHaveLength(1);
    expect(fs.existsSync(path.join(agentDir, 'sessions'))).toBe(false);
  });

  it('leaves a dir unmarked when a copy fails, so the next pass retries it', async () => {
    legacy('ui-1', 'a1');
    // A file where the store folder should be: mkdir fails.
    fs.mkdirSync(path.join(agentDir, 'sessions'), { recursive: true });
    fs.writeFileSync(storeFolder(), 'not a dir');
    expect(await copyLegacyLaunchTranscripts(base, () => agentDir, true)).toEqual({ dirs: 0, copied: 0, pending: 1 });
    expect(isLaunchDirCopied(path.join(base, 'ui-1'))).toBe(false);
  });

  it('skips a header-less transcript but still marks the dir once the rest is copied', async () => {
    legacy('ui-1', 'a1');
    legacy('ui-1', 'zz', { cwd: null });
    expect(await copyLegacyLaunchTranscripts(base, () => agentDir, true)).toEqual({ dirs: 1, copied: 1, pending: 0 });
  });

  it('skips a transcript whose header id is invalid instead of retrying it forever', async () => {
    legacy('ui-1', 'a1');
    legacy('ui-1', 'bad id!', { name: '2026-11-01_bad.jsonl' });
    expect(await copyLegacyLaunchTranscripts(base, () => agentDir, true)).toEqual({ dirs: 1, copied: 1, pending: 0 });
  });

  it("follows the settings.json sessionDir of the agent dir (Pi, Pi-Bolt)", async () => {
    const flat = path.join(root, 'flat');
    fs.mkdirSync(agentDir, { recursive: true });
    fs.writeFileSync(path.join(agentDir, 'settings.json'), JSON.stringify({ sessionDir: flat }));
    legacy('ui-1', 'a1');
    await copyLegacyLaunchTranscripts(base, () => agentDir, true);
    expect(fs.readdirSync(flat)).toHaveLength(1);
    // OMP-style callers do not read settings: the per-cwd folder is used.
    legacy('ui-2', 'b1');
    await copyLegacyLaunchTranscripts(base, () => agentDir, false);
    expect(fs.readdirSync(storeFolder())).toHaveLength(1);
  });

  it('refuses a header whose cwd is not a string (corrupt transcript), without throwing', async () => {
    const src = legacy('ui-1', 'a1');
    fs.writeFileSync(src, `${JSON.stringify({ type: 'session', id: 'a1', cwd: 123 })}\n`);
    expect(copyLegacyTranscriptSync(src, agentDir, true)).toBeNull();
    legacy('ui-1', 'b1');
    expect(await copyLegacyLaunchTranscripts(base, () => agentDir, true)).toEqual({ dirs: 1, copied: 1, pending: 0 });
  });

  it('leaves a dir unmarked when two of its files carry the same id', async () => {
    legacy('ui-1', 'a1');
    legacy('ui-1', 'a1', { name: '2026-11-02T10-00-00-000Z_a1.jsonl' });
    expect(await copyLegacyLaunchTranscripts(base, () => agentDir, true)).toEqual({ dirs: 0, copied: 1, pending: 1 });
    expect(isLaunchDirCopied(path.join(base, 'ui-1'))).toBe(false);
  });

  it('returns an empty result for a missing base', async () => {
    expect(await copyLegacyLaunchTranscripts(path.join(root, 'nope'), () => agentDir, true)).toEqual({ dirs: 0, copied: 0, pending: 0 });
  });
});

describe('OPEN-72b: per-file outcomes in the marker', () => {
  it('records an incomplete pass per file, keeps the dir unmarked, and exposes only the copied file', async () => {
    legacy('ui-1', 'a1');
    // Two files with one id: the pass ends incomplete, but the first file's
    // store copy is recorded so the retry pass and the search both know it.
    legacy('ui-1', 'a1', { name: '2026-11-02T10-00-00-000Z_a1.jsonl' });
    const result = await copyLegacyLaunchTranscripts(base, () => agentDir, true);
    expect(result).toEqual({ dirs: 0, copied: 1, pending: 1 });
    const dir = path.join(base, 'ui-1');
    expect(isLaunchDirCopied(dir)).toBe(false);
    const copied = launchDirCopiedFiles(dir);
    expect(copied.size).toBe(1);
    expect(copied.has('2026-11-01T10-00-00-000Z_a1.jsonl')).toBe(true);
    // The retry pass still completes the dir and the marker turns complete.
    fs.rmSync(path.join(base, 'ui-1', '2026-11-02T10-00-00-000Z_a1.jsonl'));
    expect(await copyLegacyLaunchTranscripts(base, () => agentDir, true)).toEqual({ dirs: 1, copied: 0, pending: 0 });
    expect(isLaunchDirCopied(dir)).toBe(true);
    expect(launchDirCopiedFiles(dir).size).toBe(0);
  });

  it('a legacy v1 marker still reads as fully copied', () => {
    const dir = path.join(base, 'ui-v1');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, STORE_COPY_MARKER), JSON.stringify({ v: 1, copiedAt: 'x', copies: [{ from: 'a.jsonl', to: '/store/a.jsonl' }] }));
    expect(isLaunchDirCopied(dir)).toBe(true);
  });
});

describe('OPEN-72a: unmarked launch dirs are copy candidates', () => {
  it('finds the transcript in an unmarked dir, and skips marked and skipped dirs', () => {
    legacy('ui-1', 'a1');
    legacy('ui-2', 'b1');
    const ui2 = path.join(base, 'ui-2');
    const b1 = path.join(ui2, '2026-11-01T10-00-00-000Z_b1.jsonl');
    expect(findLegacyTranscriptInUnmarkedDirs(base, 'b1', cwd, [])).toBe(b1);
    expect(findLegacyTranscriptInUnmarkedDirs(base, 'b1', cwd, [ui2])).toBeNull();
    // A marked dir is not a candidate even when it holds the transcript.
    fs.writeFileSync(path.join(ui2, STORE_COPY_MARKER), JSON.stringify({ v: 2, copiedAt: 'x', complete: true, files: {} }));
    expect(findLegacyTranscriptInUnmarkedDirs(base, 'b1', cwd, [])).toBeNull();
    expect(findLegacyTranscriptInUnmarkedDirs(base, 'missing', cwd, [])).toBeNull();
    expect(findLegacyTranscriptInUnmarkedDirs(path.join(root, 'nope'), 'b1', cwd, [])).toBeNull();
  });
});

describe('OPEN-72d: subagent sibling folder follows the transcript copy', { timeout: 180_000 }, () => {
  it('copies the sibling <stem>/<run id>/... folder next to the store copy, keeping mtimes', () => {
    const src = legacy('ui-1', 'a1');
    const stem = path.basename(src, '.jsonl');
    const runDir = path.join(path.dirname(src), stem, 'run-7', 'run-0');
    fs.mkdirSync(runDir, { recursive: true });
    const runFile = path.join(runDir, 'session.jsonl');
    fs.writeFileSync(runFile, '{"child":true}\n');
    fs.utimesSync(runFile, OLD_MTIME, OLD_MTIME);
    const dest = copyLegacyTranscriptSync(src, agentDir, true)!;
    const copiedRun = path.join(path.dirname(dest), stem, 'run-7', 'run-0', 'session.jsonl');
    expect(fs.readFileSync(copiedRun, 'utf8')).toBe('{"child":true}\n');
    expect(Math.abs(fs.statSync(copiedRun).mtimeMs - OLD_MTIME.getTime())).toBeLessThan(2000);
    // No sibling folder: no-op, no stray directory.
    const plain = legacy('ui-2', 'b1');
    expect(copyLegacyTranscriptSync(plain, agentDir, true)).toBe(path.join(storeFolder(), path.basename(plain)));
    expect(fs.existsSync(path.join(storeFolder(), path.basename(plain, '.jsonl')))).toBe(false);
  });

  it('stops at MAX_SUBAGENT_RUN_FILES, removes the partial folder, never fails the transcript copy', () => {
    const src = legacy('ui-1', 'a1');
    const stem = path.basename(src, '.jsonl');
    const runDir = path.join(path.dirname(src), stem, 'run-1');
    fs.mkdirSync(runDir, { recursive: true });
    for (let i = 0; i < MAX_SUBAGENT_RUN_FILES + 5; i++) {
      fs.writeFileSync(path.join(runDir, `f${i}.jsonl`), '{}\n');
    }
    const dest = copyLegacyTranscriptSync(src, agentDir, true)!;
    // OPEN-201: budget exhaustion must not leave a partial dest the
    // existsSync guard would skip forever — the folder is removed instead.
    expect(fs.existsSync(path.join(path.dirname(dest), stem, 'run-1'))).toBe(false);
    expect(fs.existsSync(dest)).toBe(true);
  });

  it('retries a shrunk sibling folder on the next pass after a budget-exhausted copy (OPEN-201)', () => {
    const src = legacy('ui-1', 'a1');
    const stem = path.basename(src, '.jsonl');
    const runDir = path.join(path.dirname(src), stem, 'run-9');
    fs.mkdirSync(runDir, { recursive: true });
    for (let i = 0; i < MAX_SUBAGENT_RUN_FILES + 5; i++) {
      fs.writeFileSync(path.join(runDir, `f${i}.jsonl`), '{}\n');
    }
    const dest = copyLegacyTranscriptSync(src, agentDir, true)!;
    expect(fs.existsSync(path.join(path.dirname(dest), stem, 'run-9'))).toBe(false);

    // The source shrinks under the cap (drop the five files past it, as a
    // cleanup pass might); the next copy attempt must complete instead of
    // skipping a partial dest.
    for (let i = MAX_SUBAGENT_RUN_FILES; i < MAX_SUBAGENT_RUN_FILES + 5; i++) {
      fs.rmSync(path.join(runDir, `f${i}.jsonl`));
    }
    const again = copyLegacyTranscriptSync(src, agentDir, true)!;
    expect(again).toBe(dest);
    const copied = fs.readdirSync(path.join(path.dirname(dest), stem, 'run-9'));
    expect(copied).toHaveLength(MAX_SUBAGENT_RUN_FILES);
  });
});
