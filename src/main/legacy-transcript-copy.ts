import * as fs from 'fs';
import * as path from 'path';
import { findTranscriptPathInFlatDir, readSessionHeaderSync, sessionDirOverride, COMPATIBLE_SESSION_ID_RE } from './providers/pi-compatible-transcripts';
import { readLaunchSessionMeta } from './launch-session-dir';

/**
 * P4 of the move to the CLI default session store: copy the transcripts
 * FineVibe used to keep in its per-launch dirs
 * (`<userData>/<provider>-sessions/<uiId>/*.jsonl`, written while FineVibe
 * passed `--session-dir`) into the folder the CLI itself uses for the
 * transcript's cwd, so `pi -r` lists them and resumes continue there.
 *
 * Copy-only and idempotent: the source is never modified or deleted (the
 * launch-dir P0 guard keeps it), a destination that already holds the id is
 * left alone, and a launch dir whose transcripts are all copied gets a
 * marker so later passes and global search skip it.
 *
 * Pi and Pi-Bolt only: they share pi's per-cwd folder rule. OMP's folder
 * rule (temp-root / home-relative spellings, hashed fallbacks) is not
 * re-implemented; legacy OMP dirs stay discoverable where they are.
 */

/** Marker written into a launch dir once every transcript in it is copied. */
export const STORE_COPY_MARKER = '.store-copy.json';

/**
 * pi's per-cwd folder name (pi 1.7.0 `session-manager.js`
 * getDefaultSessionDirPath): the resolved cwd with a leading separator
 * dropped and every `/`, `\` and `:` turned into `-`, wrapped in `--`.
 * `C:\Users\me\proj` -> `--C--Users-me-proj--`.
 */
export function piSessionFolderName(cwd: string): string {
  return `--${cwd.replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`;
}

/** The folder the CLI writes a session for `cwd` to: the user's override, else the per-cwd store folder. */
export function piStoreFolderFor(agentDir: string, cwd: string, readsSettingsSessionDir: boolean): string {
  return sessionDirOverride(agentDir, cwd, readsSettingsSessionDir)
    ?? path.join(agentDir, 'sessions', piSessionFolderName(cwd));
}

/** The header's cwd when it is a usable string (a corrupt header may carry anything). */
function headerCwd(header: { cwd?: unknown } | null): string | null {
  return header && typeof header.cwd === 'string' && header.cwd ? header.cwd : null;
}

/**
 * Copy one legacy transcript into the CLI store. Returns the store path
 * (the existing copy when the id is already there), or null when the file
 * cannot be placed (no valid header, no cwd) or the copy failed.
 */
export function copyLegacyTranscriptSync(file: string, agentDir: string, readsSettingsSessionDir: boolean): string | null {
  const header = readSessionHeaderSync(file);
  const cwd = headerCwd(header);
  if (!header || !COMPATIBLE_SESSION_ID_RE.test(header.id) || !cwd) return null;
  const folder = piStoreFolderFor(agentDir, cwd, readsSettingsSessionDir);
  const existing = findTranscriptPathInFlatDir(folder, header.id, cwd, true);
  if (existing) return existing;
  const name = path.basename(file).endsWith(`_${header.id}.jsonl`)
    ? path.basename(file)
    : `${new Date().toISOString().replace(/[:.]/g, '-')}_${header.id}.jsonl`;
  const dest = path.join(folder, name);
  // Copy under a non-.jsonl name, then rename: the CLI's session picker and
  // global search never see a half-written transcript.
  const partial = `${dest}.partial`;
  try {
    fs.mkdirSync(folder, { recursive: true });
    fs.copyFileSync(file, partial);
    // Keep the source mtime: the CLI's session picker orders by it, and a
    // fresh mtime would float every old conversation to the top.
    const st = fs.statSync(file);
    fs.utimesSync(partial, st.atime, st.mtime);
    if (fs.existsSync(dest)) {
      fs.rmSync(partial, { force: true });
      return findTranscriptPathInFlatDir(folder, header.id, cwd, true);
    }
    fs.renameSync(partial, dest);
    return dest;
  } catch {
    try { fs.rmSync(partial, { force: true }); } catch { /* best effort */ }
    return null;
  }
}

/** True once every transcript in this launch dir has been copied. */
export function isLaunchDirCopied(dir: string): boolean {
  return fs.existsSync(path.join(dir, STORE_COPY_MARKER));
}

export interface LegacyCopyResult {
  /** Launch dirs fully copied (and marked) in this pass. */
  dirs: number;
  /** Transcripts newly written to the store in this pass. */
  copied: number;
  /** Launch dirs left unmarked because a copy failed (or an id repeats); retried next pass. */
  pending: number;
}

/**
 * Copy every unmarked legacy launch dir under `base`. A dir is marked only
 * when each of its transcripts is in the store (or has no header to place);
 * a failure leaves it unmarked for the next pass. Dirs without a sidecar
 * have no recorded profile and stay where they are. Yields between files so
 * the main process stays responsive.
 */
export async function copyLegacyLaunchTranscripts(
  base: string,
  agentDirOf: (configDir?: string) => string,
  readsSettingsSessionDir: boolean,
): Promise<LegacyCopyResult> {
  const result: LegacyCopyResult = { dirs: 0, copied: 0, pending: 0 };
  let names: string[];
  try {
    names = await fs.promises.readdir(base);
  } catch {
    return result;
  }
  for (const name of names) {
    const dir = path.join(base, name);
    try {
      if (!(await fs.promises.lstat(dir)).isDirectory() || isLaunchDirCopied(dir)) continue;
      const files = (await fs.promises.readdir(dir)).filter((f) => f.endsWith('.jsonl'));
      if (files.length === 0) continue;
      const meta = readLaunchSessionMeta(dir);
      // No sidecar: the profile is unknown, so the dir stays where it is (and
      // stays searchable). Not counted as pending: no later pass can change it.
      if (!meta) continue;
      const agentDir = agentDirOf(meta.configDir);
      const copies: Array<{ from: string; to: string }> = [];
      const seenIds = new Set<string>();
      let complete = true;
      for (const f of files) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        const src = path.join(dir, f);
        const header = readSessionHeaderSync(src);
        // Nothing the CLI could list (no cwd, or an id it would never
        // match); it stays in place and does not hold the dir unmarked.
        const cwd = headerCwd(header);
        if (!header || !cwd || !COMPATIBLE_SESSION_ID_RE.test(header.id)) continue;
        // Two files with one id in one dir (the CLI never writes that): the
        // second would match the first's copy and never be copied itself, so
        // the dir is left unmarked rather than marked with a file missing.
        if (seenIds.has(header.id)) { complete = false; continue; }
        seenIds.add(header.id);
        const folder = piStoreFolderFor(agentDir, cwd, readsSettingsSessionDir);
        const had = findTranscriptPathInFlatDir(folder, header.id, cwd, true);
        const to = had ?? copyLegacyTranscriptSync(src, agentDir, readsSettingsSessionDir);
        if (!to) { complete = false; continue; }
        if (!had) result.copied++;
        copies.push({ from: f, to });
      }
      if (!complete) { result.pending++; continue; }
      fs.writeFileSync(path.join(dir, STORE_COPY_MARKER), JSON.stringify({ v: 1, copiedAt: new Date().toISOString(), copies }));
      result.dirs++;
    } catch {
      result.pending++;
    }
  }
  return result;
}
