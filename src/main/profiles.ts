import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { isWin } from './platform';

/** Root directory holding all auto-managed profile config dirs. */
export const PROFILES_ROOT = path.join(os.homedir(), '.finevibe', 'profiles');

/** App-generated profile ids are slug/uuid shaped; anything else is a
 * renderer-supplied value that must not steer writes outside the managed
 * root (`../../.claude` would provision a config dir the CLI reads). */
const PROFILE_ID_RE = /^[A-Za-z0-9._-]+$/;

/** True when `id` is safe to use as a managed profile dir name (and, with
 * that charset guaranteed, safe to interpolate unquoted into a remote
 * `mkdir -p ~/.finevibe/profiles/<id>`). */
export function isValidProfileId(id: string): boolean {
  return PROFILE_ID_RE.test(id) && id !== '..' && id !== '.';
}

/** Default managed config dir for a profile id. */
function managedProfileDir(profileId: string): string {
  if (!PROFILE_ID_RE.test(profileId) || profileId === '..' || profileId === '.') {
    throw new Error(`Invalid profile id: ${JSON.stringify(profileId)}`);
  }
  return path.join(PROFILES_ROOT, profileId);
}

/**
 * Whether the filesystem holding `dir` (or its nearest existing ancestor)
 * folds letter case in lookups.
 *
 * Probed rather than derived from `process.platform`: APFS can be created
 * either way on macOS, so the platform alone does not answer it. If the
 * anchor cannot be written the probe is impossible, so we fall back to the
 * platform default — Windows folds, and there an unwritable anchor means the
 * eventual `mkdir` would fail anyway.
 */
function foldsCase(dir: string): boolean {
  let anchor = path.resolve(dir);
  while (!fs.existsSync(anchor)) {
    const parent = path.dirname(anchor);
    if (parent === anchor) return true;
    anchor = parent;
  }
  const probe = path.join(anchor, `FineVibeCaseProbe-${process.pid}`);
  const flipped = path.join(anchor, `finevibeCASEprobe-${process.pid}`);
  try {
    fs.writeFileSync(probe, '');
    return fs.existsSync(flipped);
  } catch {
    return isWin;
  } finally {
    try { fs.unlinkSync(probe); } catch { /* already gone */ }
  }
}

/**
 * Canonical form of a config dir for collision comparison.
 *
 * `path.resolve` alone is not enough. It normalizes `..` but leaves symlinks,
 * Windows 8.3 short names, and letter case intact, so `~/a` symlinked to
 * `~/b`, `C:\\PRO~1\\FOO`, and `c:\\profiles\\foo` all compare unequal while
 * naming one directory — which is exactly how two providers end up silently
 * sharing sessions and auth through a guard meant to stop it. `realpath`
 * collapses the link and short-name forms; the case fold covers the rest on
 * filesystems that fold.
 */
function canonicalDir(dir: string): string {
  let resolved = path.resolve(dir);
  // OPEN-130: realpathSync throws on a not-yet-existing tail, and the old
  // catch kept the raw resolve form — so a target under a SYMLINKED existing
  // ancestor compared as "inside home" while the filesystem would create it
  // wherever the link points. Walk to the deepest EXISTING ancestor, realpath
  // that (collapsing the link), and re-join the missing suffix; if the
  // ancestor's real location leaves home, the containment check in
  // provisionProfileDir then rejects the re-joined target naturally.
  const missing: string[] = [];
  let anchor = resolved;
  while (!fs.existsSync(anchor)) {
    const parent = path.dirname(anchor);
    if (parent === anchor) break;
    missing.push(path.basename(anchor));
    anchor = parent;
  }
  try {
    resolved = path.join(fs.realpathSync(anchor), ...missing.reverse());
  } catch {
    // Even the anchor is unresolvable (unreachable root): the resolved path
    // is the best available answer.
  }
  return foldsCase(resolved) ? resolved.toLowerCase() : resolved;
}

/**
 * Provision (mkdir -p) a profile config dir and return its resolved absolute
 * path. With no customPath, uses the managed location under PROFILES_ROOT.
 * A custom path is expanded (leading ~) and resolved to an absolute path.
 *
 * A path already used by another profile is rejected, regardless of provider:
 * sharing a config tree also shares credentials and transcripts. Re-provisioning
 * the same profile ID and path remains allowed.
 *
 * The check covers the managed path as well as custom ones — a `profileId`
 * that reaches an existing profile's directory only by case or through a
 * symlink is the same collision — and compares canonical forms, so it cannot
 * be bypassed by spelling.
 */
export function provisionProfileDir(
  profileId: string,
  customPath?: string,
  newProviderId?: string,
  existingProfiles: ReadonlyArray<{ id?: string; providerId: string; configDir: string }> = []
): string {
  const trimmed = customPath?.trim();
  const dir = trimmed
    ? path.resolve(trimmed.replace(/^~(?=$|[/\\])/, os.homedir()))
    : managedProfileDir(profileId);

  const target = canonicalDir(dir);
  // P2-39 containment, mirroring the MCP config-dir gate (isManagedMcpConfigDir
  // in claude-cli.ts): customPath is renderer-supplied, this function mkdir -p's
  // it, and the CLI then reads config from there - an ungated value is a
  // directory-creation sink anywhere the CLI can login/read. Allowed root: the
  // user's home tree, under which every legitimate CLI config dir and
  // PROFILES_ROOT live. Canonical compare, symlink-safe: canonicalDir resolves
  // links in the nearest existing ancestor and folds case, so `~`-expanded
  // traversals and link spellings cannot escape it.
  const homeRoot = canonicalDir(os.homedir());
  const homeRel = path.relative(homeRoot, target);
  // P2-39 + scout-2: target === the home ROOT is rejected too — the CLI
  // then writes settings.json/.credentials.json/projects directly into
  // the home root, and store.ts:245 deliberately refuses to gate the app's
  // own fs:* IPC on the home root, so that polluted tree is the one place
  // the containment guards do not cover.
  if (homeRel === '' || homeRel === '..' || homeRel.startsWith(`..${path.sep}`) || path.isAbsolute(homeRel)) {
    throw new Error(
      `Profile path ${dir} ${homeRel === '' ? 'is your home directory itself' : 'is outside your home directory'}. ` +
      `Choose a dedicated directory under ${os.homedir()} — each profile's config dir must live in your user tree.`
    );
  }
  const collision = existingProfiles.find(
    (p) => p.id !== profileId && canonicalDir(p.configDir) === target
  );
  if (collision) {
    throw new Error(
      `Profile path ${dir} is already used by a ${collision.providerId} profile. ` +
      `Choose a different directory — each profile needs its own config dir.`
    );
  }

  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
