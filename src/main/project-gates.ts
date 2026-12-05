/**
 * Row 26 slice 5: the project-root gate the fs and git IPC domains share.
 *
 * Verbatim move out of ipc-handlers.ts. They live here because the fs domain
 * (ipc/fs-domains.ts) and the git/pty gates that stay in ipc-handlers.ts both
 * need them, and a domain module must never import back into ipc-handlers.ts
 * (the slice-1 seam contract): a shared gate needs a shared home.
 *
 *  - `isWithinKnownProject`: canonical membership in the store's project root
 *    set (P1-12 `deriveGateRoots` output).
 */
import { getKnownProjectPaths } from './store';
import { canonicalPath, canonicalRoot, isWithin } from './fs-utils';

/**
 * Check if a resolved path is within one of the known project directories.
 */
export function isWithinKnownProject(resolvedPath: string): boolean {
  const target = canonicalPath(resolvedPath);
  const paths = getKnownProjectPaths();
  return paths.some(p => isWithin(canonicalRoot(p), target));
}
