/**
 * Row 26 slice 2: the app and mcp domains.
 *
 * Follows the seam contract of leaf-domains.ts: channels stay string literals
 * (`ipc-channel-parity.test.ts` pins both ends), closure state arrives as
 * injected deps and never as an import back into `ipc-handlers.ts`, and the
 * handler bodies are a verbatim move.
 */
import { app, ipcMain, shell } from 'electron';
import * as path from 'path';
import { fetchDiscussionTimestamps } from '../discussions-feed';
import { addMcpServer, type McpServerConfig } from '../claude-cli';

export interface AppDomainsDeps {
  /** Project-membership gate from ipc-handlers (canonical, state-backed). */
  isWithinKnownProject: (resolvedPath: string) => boolean;
  /** __dirname-relative browser-tab preload path, computed where it lives. */
  getBrowserPreloadPath: () => string;
}

export function registerAppDomains(deps: AppDomainsDeps): void {
  ipcMain.handle('app:getVersion', () => app.getVersion());
  ipcMain.handle('app:getBrowserPreloadPath', () => deps.getBrowserPreloadPath());
  ipcMain.handle('app:getDiscussionTimestamps', () => fetchDiscussionTimestamps());

  ipcMain.handle('app:openExternal', (_event, url: string) => {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      // Same outcome as before — the invoke rejects — but explicit rather than
      // an escaping TypeError.
      throw new Error('Invalid URL');
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new Error('Only HTTP(S) URLs are allowed');
    }
    // OPEN-58b: open what was validated, the parser's serialization, not the
    // raw string (they can differ: whitespace, control characters).
    return shell.openExternal(parsed.href);
  });

  ipcMain.handle('mcp:addServer', (_event, name: string, config: McpServerConfig, scope: 'user' | 'project', projectPath?: string, configDir?: string) => {
    // OPEN-58c: the project key names where the CLI will load the server's command from.
    if (scope === 'project' && (!projectPath || !deps.isWithinKnownProject(path.resolve(projectPath)))) {
      return { success: false, error: 'Path is not within a known project' };
    }
    try {
      addMcpServer(name, config, scope, projectPath, configDir);
      return { success: true };
    } catch (err) {
      console.error('mcp:addServer failed:', err);
      return { success: false, error: String(err) };
    }
  });
}
