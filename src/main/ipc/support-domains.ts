/**
 * Row 26 slice 3: profiles domain.
 *
 * Seam contract unchanged (leaf-domains.ts): string-literal channels, closure
 * state injected; handler bodies verbatim.
 */
import { ipcMain } from 'electron';
import { provisionProfileDir } from '../profiles';
import { loadState } from '../store';
import { getKeychainIsolationStatus } from '../claude-keychain';
import { type ProviderId } from '../../shared/types';

export function registerSupportDomains(): void {
  // Provision (create) a profile's config dir. Returns the resolved absolute
  // path and whether it is the auto-managed location.
  ipcMain.handle('profiles:provision', async (_event, profileId: string, customPath?: string, providerId?: ProviderId) => {
    const configDir = provisionProfileDir(profileId, customPath, providerId, loadState().profiles ?? []);
    return { configDir, managed: !customPath?.trim() };
  });

  // Report whether the installed Claude Code build can isolate per-profile
  // logins on this platform (macOS keychain namespacing). Drives the profile
  // guardrail in the UI.
  ipcMain.handle('profiles:keychainStatus', () => {
    return getKeychainIsolationStatus();
  });
}
