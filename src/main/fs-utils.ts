import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { isWin } from './platform';
import { boundedSet } from './bounded-map';

/** `%NAME%` env-var reference, the Windows shell's expansion syntax. */
const WIN_ENV_REF_RE = /%([^%]+)%/g;
/**
 * OPEN-58g: the only `%NAME%` references expanded in a user-typed path. The
 * result goes back to the renderer (fs:expandPath), so expanding ANY variable
 * would read secrets such as an API key out of main's environment. Other
 * names stay literal, as an unknown variable always did.
 */
export const PATH_ENV_NAMES: ReadonlySet<string> = new Set([
  'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA',
  'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432', 'PUBLIC', 'TEMP', 'TMP',
  'SYSTEMDRIVE', 'SYSTEMROOT', 'WINDIR', 'ONEDRIVE', 'USERNAME',
]);

/**
 * True when `target` is `root` itself or sits under it. Both sides must be
 * canonical (`canonicalRoot` / `canonicalPath`) — mixed spellings are what let
 * one path form bypass a gate the other form passed (P1-17). Moved here from
 * ipc-handlers.ts (row 26 slice 5): the fs IPC gates and the git gates are the
 * same predicate and must not be kept in two files.
 */
export function isWithin(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

/**
 * Expand a leading `~` to the home dir — in both spellings users type:
 * `~/…` everywhere, and `~\…` on Windows, where cmd/PowerShell accept the
 * backslash form and these paths never reach a shell that would expand it.
 * A bare `~` is the home dir itself.
 *
 * On Windows only, also expand `%NAME%` env-var references. Paths typed into
 * preferences (project dirs, config dirs) reach main verbatim, and the
 * Windows shell never sees them, so `%APPDATA%`-style values would otherwise
 * become literal directory names. An unset variable stays literal: expanding
 * to empty would splice segments out of the path, while a raw `%NAME%` is at
 * least what the user typed. POSIX shells expand `$NAME` before any value
 * reaches us, and a literal `%NAME%` — like a literal `~\` — is legal POSIX
 * filename data, so POSIX paths pass through untouched.
 */
export function expandUserPath(filePath: string): string {
  let expanded = filePath;
  if (expanded === '~' || expanded.startsWith('~/') || (isWin && expanded.startsWith('~\\'))) {
    // Join the remainder component-wise: on Windows it arrives as `git\my-project`,
    // `git/my-project` or a mix. Elsewhere only `/` separates, and a backslash is
    // part of the name.
    const separators = isWin ? /[\\/]+/ : /\/+/;
    expanded = path.join(os.homedir(), ...expanded.slice(1).split(separators).filter(Boolean));
    // A trailing separator the user typed is part of the spelling (`~/` names the
    // home dir AS a directory); the component split drops it, so it is re-appended
    // in the host spelling — the exact output `path.join(home, '/')` produced.
    if ((isWin ? /[\\/]$/ : /\/$/).test(filePath.slice(1))) expanded += path.sep;
  }
  if (isWin && expanded.includes('%')) {
    expanded = expanded.replace(WIN_ENV_REF_RE, (ref, name: string) =>
      PATH_ENV_NAMES.has(name.toUpperCase()) ? (process.env[name] ?? ref) : ref);
  }
  return expanded;
}

/** Already absolute in the Windows sense: a drive root (`E:\`) or a UNC share. */
const WIN_ABSOLUTE_RE = /^(?:[a-zA-Z]:[\\/]|\\\\)/;

/**
 * The single resolve step every `fs:` channel applies to a renderer path:
 * expand the user spellings ({@link expandUserPath}), then `path.resolve`,
 * which normalizes separators and the drive spelling. The renderer composes
 * paths with `/` (its own join helper), so Windows receives the mixed
 * `E:\AI/Acme` verbatim; resolving here is what keeps that spelling
 * from being persisted as a project path and makes every gate comparison
 * see ONE spelling of one directory. A relative path resolves against
 * main's cwd — the documented behavior of every channel that uses it.
 *
 * A Windows-absolute spelling is normalized in its OWN syntax and returned
 * without a host resolve: on a non-Windows host `E:\AI` is not absolute, so
 * `path.resolve` prepends the cwd and turns the project's drive path into a
 * directory under the checkout. On Windows this branch and `path.resolve`
 * produce the same string, so production behavior is unchanged.
 */
export function resolveUserPath(rawPath: string): string {
  const expanded = expandUserPath(rawPath);
  if (isWin) {
    const winSpelling = expanded.replaceAll('/', '\\');
    if (WIN_ABSOLUTE_RE.test(winSpelling)) return path.win32.normalize(winSpelling);
  }
  return path.resolve(expanded);
}

/**
 * Resolve existing links, including a link in an existing parent directory.
 * Path *comparisons* must use this: the same directory can be spelled with a
 * different drive-letter case, separator style, `..` segment, junction or
 * link, and on Windows realpathSync also returns the real casing. Non-existent
 * paths fall back to their resolved form with canonicalized parents.
 *
 * P2-59: every gated `fs:`/`git:` IPC canonicalizes its target *and* its
 * allowed roots, synchronously, on the main process. Canonical forms are
 * cached: the parent walk of a non-existent target stops at the first
 * existing ancestor and the whole chain is ONE target-cache entry (LRU, short
 * TTL, so a path that a `create`/`write`/`stat` gate saw missing is re-solved
 * soon after it appears). Roots — project dirs, CLI config dirs — change only
 * with the store, so they go through {@link canonicalRoot} and live until
 * {@link invalidateCanonicalPathCache}. The cache changes throughput, not
 * policy: every returned value equals the pre-cache implementation's for the
 * same filesystem state.
 */
/** Target-LRU bound; gate traffic revisits a handful of roots repeatedly. */
export const TARGET_CANONICAL_CACHE_MAX = 256;
/** How long a target's canonical form may serve; roots are not TTL'd. */
export const TARGET_CANONICAL_TTL_MS = 5_000;
/** Root-LRU bound; the gate re-reads a bounded project + profile set. */
export const ROOT_CANONICAL_CACHE_MAX = 1024;

const rootCanonicalCache = new Map<string, string>();
const targetCanonicalCache = new Map<string, { value: string; expiresAt: number }>();

export function canonicalPath(filePath: string): string {
  const resolved = path.resolve(filePath);
  const hit = targetCanonicalCache.get(resolved);
  if (hit !== undefined) {
    if (hit.expiresAt > Date.now()) {
      // Insertion order doubles as recency: re-inserting on a hit makes the
      // size cap evict the least recently used entry.
      targetCanonicalCache.delete(resolved);
      targetCanonicalCache.set(resolved, hit);
      return hit.value;
    }
    targetCanonicalCache.delete(resolved);
  }
  const value = canonicalChain(resolved);
  boundedSet(targetCanonicalCache, resolved, { value, expiresAt: Date.now() + TARGET_CANONICAL_TTL_MS }, TARGET_CANONICAL_CACHE_MAX);
  return value;
}

/**
 * Canonicalize a gate ROOT (project dir, CLI config dir). Roots are re-read
 * from the store on every gate call, so caching the canonical form is what
 * keeps one slow root (OneDrive, dead mount, spun-down drive) off the hot
 * path after its first resolution. Entries live for the process and are
 * dropped by {@link invalidateCanonicalPathCache}.
 */
export function canonicalRoot(dirPath: string): string {
  const resolved = path.resolve(dirPath);
  const hit = rootCanonicalCache.get(resolved);
  if (hit !== undefined) {
    // B1: insertion order doubles as recency (the target-LRU idiom above),
    // so the size cap evicts the least recently used root, not the first
    // root the session ever gated on.
    rootCanonicalCache.delete(resolved);
    rootCanonicalCache.set(resolved, hit);
    return hit;
  }
  const value = canonicalChain(resolved);
  boundedSet(rootCanonicalCache, resolved, value, ROOT_CANONICAL_CACHE_MAX);
  return value;
}

/** Drop every cached canonical form (project add/remove, configDir change). */
export function invalidateCanonicalPathCache(): void {
  rootCanonicalCache.clear();
  targetCanonicalCache.clear();
}

let lastRootsSignature: string | null = null;

/**
 * Store-persist hook (wired at `store:save`): the root cache is keyed on the
 * project set and the profile configDirs, so invalidate when a state write
 * changes exactly those. Every other state write (preferences, session
 * history) leaves the cache warm. Returns whether the root set CHANGED —
 * the caller drops every other root-keyed memo (store.ts' gate-root memo,
 * B2) on the same delta.
 *
 * OPEN-110: the FIRST observation seeds the baseline and reports no change.
 * `lastRootsSignature` is only ever null before this function has run once,
 * and both caches it guards start empty in that same window, so the old
 * unconditional `changed = true` made the first store:save of every process
 * drop root-keyed memos that could not hold stale entries. The documented
 * cost: a caller that populates a root-keyed memo WITHOUT going through this
 * hook before the first store:save keeps that memo across the first persist -
 * every memo in the tree is derived from the same state the signature
 * captures, so it cannot be stale on the first write.
 */
export function invalidateCanonicalPathIfRootsChanged(state: {
  projects?: { path?: unknown }[];
  profiles?: { configDir?: unknown }[];
}): boolean {
  const signature = JSON.stringify([
    (state.projects ?? []).map(p => p.path),
    (state.profiles ?? []).map(p => p.configDir),
  ]);
  const changed = lastRootsSignature !== null && signature !== lastRootsSignature;
  lastRootsSignature = signature;
  if (changed) invalidateCanonicalPathCache();
  return changed;
}

/**
 * realpath the deepest existing ancestor and re-append the missing tail. The
 * walk stops at the first existing ancestor, so a non-existent path costs one
 * bounded chain instead of a `realpathSync` recursion per level; an
 * unresolvable filesystem root falls back to the resolved form.
 */
function canonicalChain(resolved: string): string {
  const missing: string[] = [];
  let current = resolved;
  for (;;) {
    let real: string;
    try {
      real = fs.realpathSync(current);
    } catch {
      const parent = path.dirname(current);
      if (parent === current) {
        return missing.length === 0 ? current : path.join(current, ...missing);
      }
      missing.unshift(path.basename(current));
      current = parent;
      continue;
    }
    return missing.length === 0 ? real : path.join(real, ...missing);
  }
}

export function readFileSafe(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, 'utf-8');
  } catch {
    return null;
  }
}

export function readJsonSafe(filePath: string): Record<string, unknown> | null {
  try {
    const content = fs.readFileSync(filePath, 'utf-8');
    return JSON.parse(content);
  } catch {
    return null;
  }
}

export function readDirSafe(dirPath: string): string[] {
  try {
    return fs.readdirSync(dirPath);
  } catch {
    return [];
  }
}

export function fileExists(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function dirExists(dirPath: string): boolean {
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

export const BINARY_SNIFF_BYTES = 8000;

export function isBinaryBuffer(buf: Buffer): boolean {
  const len = Math.min(buf.length, BINARY_SNIFF_BYTES);
  for (let i = 0; i < len; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

/**
 * macOS treats these directories as opaque *packages*: `shell.openPath` on one
 * hands it to its default handler — a `.app` starts running, an `.xcodeproj`
 * launches Xcode — instead of showing its contents. Callers that mean "show me
 * this folder" must reveal these in the parent rather than open them.
 */
const MAC_PACKAGE_EXTENSIONS = new Set([
  '.app', '.bundle', '.framework', '.plugin', '.playground', '.xcodeproj', '.xcworkspace',
]);

/** True when `dirPath` is a directory macOS would launch rather than browse. */
export function isMacPackagePath(dirPath: string): boolean {
  return MAC_PACKAGE_EXTENSIONS.has(path.extname(dirPath).toLowerCase());
}

/**
 * Take an existing directory under the shared `/tmp` for this user alone. Its
 * name is guessable, so another user can create it first: false means it is
 * theirs (or a link), and nothing private may be written there. One of our own
 * that others can open is closed to them. Windows' `%TEMP%` is already per user.
 */
export function claimPrivateDir(dir: string): boolean {
  if (isWin) return true;
  const st = fs.lstatSync(dir);
  if (!st.isDirectory() || st.uid !== process.getuid?.()) return false;
  if (st.mode & 0o077) fs.chmodSync(dir, 0o700);
  return true;
}
