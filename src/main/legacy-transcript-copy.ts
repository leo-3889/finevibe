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
 * Marker contents (v2, OPEN-72b). `files` records the PER-FILE outcome: each
 * transcript basename mapped to the store path its copy lives at (or already
 * occupied). A dir left `complete: false` after a partial failure keeps its
 * already-copied files recorded, so the launch-dir scan can skip exactly
 * those and never list a transcript twice (store + launch dir). v1 markers
 * (`{ v: 1, copies }`, written before OPEN-72b) mean "fully copied": they
 * carry no per-file map and their dirs are skipped whole.
 */
export interface StoreCopyMarker {
  v: number;
  copiedAt: string;
  /** false = a partial pass: some files failed, the next pass retries them. */
  complete: boolean;
  /** transcript basename -> store path of its copy (only copied/present files). */
  files: Record<string, string>;
}

function readStoreCopyMarker(dir: string): StoreCopyMarker | null {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(dir, STORE_COPY_MARKER), 'utf-8'));
    if (!raw || typeof raw !== 'object') return null;
    if (raw.v === 1) return { v: 1, copiedAt: String(raw.copiedAt ?? ''), complete: true, files: {} };
    return {
      v: 2,
      copiedAt: String(raw.copiedAt ?? ''),
      complete: raw.complete === true,
      files: raw.files && typeof raw.files === 'object' ? raw.files as Record<string, string> : {},
    };
  } catch {
    return null;
  }
}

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
  if (existing) {
    copySubagentSiblingFolderSync(file, existing);
    return existing;
  }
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
    copySubagentSiblingFolderSync(file, dest);
    return dest;
  } catch {
    try { fs.rmSync(partial, { force: true }); } catch { /* best effort */ }
    return null;
  }
}

/** True once every transcript in this launch dir has been copied (v2 `complete`, or a v1 marker). */
export function isLaunchDirCopied(dir: string): boolean {
  return readStoreCopyMarker(dir)?.complete === true;
}

/**
 * Basenames of this launch dir's transcripts that already have a store copy
 * per the marker (OPEN-72b). Non-empty only for a dir left INCOMPLETE by a
 * partial pass; the launch-dir scan uses it to skip those files instead of
 * listing them twice. Empty for unmarked and fully-copied dirs.
 */
export function launchDirCopiedFiles(dir: string): Set<string> {
  const marker = readStoreCopyMarker(dir);
  if (!marker || marker.complete) return new Set();
  return new Set(Object.keys(marker.files));
}

/**
 * Find `cliSessionId`'s transcript in any UNMARKED launch dir under `base`
 * (OPEN-72a): the boot copy may not have reached a pre-move row's dir yet,
 * and a resume must not dead-end on "No session found" because of that race.
 * `skip` excludes dirs already checked by the caller. Marked dirs are never
 * candidates: their transcripts are in the store, which the resume checks
 * first. Flat-dir semantics (no cwd requirement), like every launch-dir lookup.
 */
export function findLegacyTranscriptInUnmarkedDirs(
  base: string,
  cliSessionId: string,
  cwd: string,
  skip: readonly string[],
): string | null {
  let names: string[];
  try {
    names = fs.readdirSync(base);
  } catch {
    return null;
  }
  const skipped = new Set(skip);
  for (const name of names.sort()) {
    const dir = path.join(base, name);
    if (skipped.has(dir)) continue;
    try {
      if (!fs.statSync(dir).isDirectory() || isLaunchDirCopied(dir)) continue;
    } catch {
      continue;
    }
    const found = findTranscriptPathInFlatDir(dir, cliSessionId, cwd);
    if (found) return found;
  }
  return null;
}

/**
 * Ceiling for one subagent sibling-folder copy (OPEN-72d): the owner's real
 * data held ~350 files under one stem folder, so the cap is a runaway guard,
 * not a sizing knob. A folder past the cap is NOT left half-copied: the
 * partial dest is removed (OPEN-201 — a partial folder would otherwise be
 * skipped forever by the existsSync guard on every later pass), and the rest
 * stays in the launch dir (which is never deleted), so the next pass retries
 * from clean.
 */
export const MAX_SUBAGENT_RUN_FILES = 2000;

/**
 * pi-subagents resolves a run's bookkeeping relative to the PARENT transcript
 * file: `<dirname(parent)>/<basename-without-.jsonl>/<runId>/...`
 * (`getSubagentSessionRoot` in the extension's src/extension/index.js).
 * A legacy copy moved only the top-level `.jsonl`, so the store copy had no
 * sibling folder. This copies the sibling folder (bounded by
 * MAX_SUBAGENT_RUN_FILES) next to the store copy, keeping file mtimes.
 * Failure never fails the transcript copy: the transcript is what must move.
 * Documented limit: a renamed (non-conforming) source file lands under a new
 * `<ts>_<id>.jsonl` name in the store, so its stem folder does not match the
 * store filename and is left behind.
 */
function copySubagentSiblingFolderSync(srcFile: string, destFile: string): void {
  const stem = path.basename(srcFile, path.extname(srcFile));
  const src = path.join(path.dirname(srcFile), stem);
  const dest = path.join(path.dirname(destFile), stem);
  if (fs.existsSync(dest) || !fs.existsSync(src)) return;
  let budget = MAX_SUBAGENT_RUN_FILES;
  // OPEN-201: budget exhaustion (or a throw mid-walk) leaves a PARTIAL dest
  // that the existsSync guard above would skip forever on every later pass.
  // Flag the interruption so the partial folder is removed and the next pass
  // starts the copy clean; the launch dir is never deleted, so the source
  // survives.
  let incomplete = false;
  const walk = (s: string, d: string): void => {
    fs.mkdirSync(d, { recursive: true });
    for (const name of fs.readdirSync(s)) {
      if (budget <= 0) {
        incomplete = true;
        return;
      }
      const sp = path.join(s, name);
      const dp = path.join(d, name);
      const st = fs.statSync(sp);
      if (st.isDirectory()) walk(sp, dp);
      else if (st.isFile()) {
        fs.copyFileSync(sp, dp);
        try { fs.utimesSync(dp, st.atime, st.mtime); } catch { /* best effort */ }
        budget--;
      }
    }
  };
  try {
    walk(src, dest);
  } catch {
    // The transcript copy is what matters; the sibling folder retries next pass.
    incomplete = true;
  }
  if (incomplete) {
    try { fs.rmSync(dest, { recursive: true, force: true }); } catch { /* best effort */ }
  }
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
      const filesOut: Record<string, string> = {};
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
        // Per-file outcome (OPEN-72b): recorded even when the pass ends
        // incomplete, so a retry pass and the launch-dir scan both know the
        // file is already in the store.
        filesOut[f] = to;
      }
      // An incomplete pass still records its per-file outcomes: the next boot
      // pass retries the failures, and the search skips only the copied files.
      fs.writeFileSync(path.join(dir, STORE_COPY_MARKER), JSON.stringify({
        v: 2,
        copiedAt: new Date().toISOString(),
        complete,
        files: filesOut,
      }));
      if (!complete) { result.pending++; continue; }
      result.dirs++;
    } catch {
      result.pending++;
    }
  }
  return result;
}
