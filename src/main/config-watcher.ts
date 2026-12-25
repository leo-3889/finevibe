import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import type { BrowserWindow } from 'electron';
import type { ProviderId } from '../shared/types';
import { isLinux } from './platform';

const DEBOUNCE_MS = 500;

let debounceTimer: ReturnType<typeof setTimeout> | null = null;
let watchedFiles: string[] = [];
/**
 * OPEN-60: every config dir of the current project, watched or not. A dir that
 * did not exist at project switch used to be skipped for good, and one deleted
 * later went silent (`error` swallowed). `rearmTick` re-checks the list on a
 * timer: a missing dir is watched once it appears, a failed watch is closed
 * and re-armed when the dir is back. Bounded by the fixed per-provider list.
 */
let dirTargets: { dir: string; watcher: fs.FSWatcher | null }[] = [];
let rearmTimer: ReturnType<typeof setInterval> | null = null;
let currentProjectPath: string | null = null;
let currentWin: BrowserWindow | null = null;
let currentProviderId: ProviderId | null = null;

/** How often a missing or failed config dir is re-checked. */
export const CONFIG_DIR_REARM_MS = 5000;

function notify(): void {
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => {
    if (currentWin && !currentWin.isDestroyed()) {
      currentWin.webContents.send('config:changed');
    }
  }, DEBOUNCE_MS);
}

function watchFile(filePath: string): void {
  fs.watchFile(filePath, { interval: 2000 }, () => notify());
  watchedFiles.push(filePath);
}

function armDir(target: { dir: string; watcher: fs.FSWatcher | null }): boolean {
  if (target.watcher || !fs.existsSync(target.dir)) return false;
  try {
    // Linux: Node's recursive watch spends one inotify watch per subdirectory
    // with no ignore filter (the reason git-watcher avoids it); the top level
    // is what lists agents/skills/commands, so watch only that there.
    const watcher = fs.watch(target.dir, { recursive: !isLinux }, () => notify());
    watcher.on('error', () => {
      // Deleted or unreadable: drop the handle; the next tick re-arms it.
      watcher.close();
      if (target.watcher === watcher) target.watcher = null;
      notify();
    });
    target.watcher = watcher;
    return true;
  } catch {
    return false;
  }
}

function watchDir(dirPath: string): void {
  const target = { dir: dirPath, watcher: null };
  dirTargets.push(target);
  armDir(target);
}

function rearmTick(): void {
  let armed = false;
  for (const target of dirTargets) if (armDir(target)) armed = true;
  // A dir that just appeared may already hold agents/skills the panel lists.
  if (armed) notify();
}

function stopAll(): void {
  if (debounceTimer) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }
  if (rearmTimer) {
    clearInterval(rearmTimer);
    rearmTimer = null;
  }
  for (const f of watchedFiles) fs.unwatchFile(f);
  watchedFiles = [];
  for (const t of dirTargets) t.watcher?.close();
  dirTargets = [];
}

function setupCopilotWatchers(projectPath: string): void {
  const home = os.homedir();
  const copilotDir = path.join(home, '.copilot');

  const files = [
    path.join(copilotDir, 'mcp-config.json'),
    path.join(projectPath, '.copilot', 'mcp-config.json'),
    path.join(projectPath, '.github', 'hooks', 'finevibe-copilot-hooks.json'),
  ];
  for (const f of files) watchFile(f);

  const dirs = [
    path.join(copilotDir, 'agents'),
    path.join(copilotDir, 'skills'),
    path.join(projectPath, '.github', 'agents'),
    path.join(projectPath, '.github', 'skills'),
  ];
  for (const d of dirs) watchDir(d);
}

function setupClaudeWatchers(projectPath: string): void {
  const home = os.homedir();
  const claudeDir = path.join(home, '.claude');

  // Config files
  const files = [
    path.join(home, '.claude.json'),
    path.join(claudeDir, 'settings.json'),
    path.join(home, '.mcp.json'),
    path.join(projectPath, '.claude', 'settings.json'),
    path.join(projectPath, '.mcp.json'),
  ];
  for (const f of files) watchFile(f);

  // Directories for agents/skills/commands
  const dirs = [
    path.join(claudeDir, 'agents'),
    path.join(claudeDir, 'skills'),
    path.join(claudeDir, 'commands'),
    path.join(projectPath, '.claude', 'agents'),
    path.join(projectPath, '.claude', 'skills'),
    path.join(projectPath, '.claude', 'commands'),
  ];
  for (const d of dirs) watchDir(d);
}

function setupCodexWatchers(projectPath: string): void {
  const home = os.homedir();
  const codexDir = path.join(home, '.codex');

  const files = [
    path.join(codexDir, 'config.toml'),
    path.join(projectPath, '.codex', 'config.toml'),
  ];
  for (const f of files) watchFile(f);

  const dirs = [
    path.join(codexDir, 'agents'),
    path.join(codexDir, 'skills'),
    path.join(projectPath, '.codex', 'agents'),
    path.join(projectPath, '.codex', 'skills'),
  ];
  for (const d of dirs) watchDir(d);
}

function setupGeminiWatchers(projectPath: string): void {
  const home = os.homedir();

  const files = [
    path.join(home, '.gemini', 'settings.json'),
    path.join(projectPath, '.gemini', 'settings.json'),
  ];
  for (const f of files) watchFile(f);

  // The folders getGeminiConfig lists.
  for (const root of [home, projectPath]) {
    watchDir(path.join(root, '.gemini', 'agents'));
    watchDir(path.join(root, '.gemini', 'commands'));
  }
}

export function startConfigWatcher(win: BrowserWindow, projectPath: string, providerId: ProviderId = 'claude'): void {
  if (projectPath === currentProjectPath && providerId === currentProviderId) {
    // SA-P2-11: window recreation reuses the same (projectPath, providerId);
    // rebind so notifications reach the live window, keep the fs watchers.
    currentWin = win;
    return;
  }
  stopAll();
  currentWin = win;
  currentProjectPath = projectPath;
  currentProviderId = providerId;
  if (providerId === 'codex') {
    setupCodexWatchers(projectPath);
  } else if (providerId === 'gemini') {
    setupGeminiWatchers(projectPath);
  } else if (providerId === 'copilot') {
    setupCopilotWatchers(projectPath);
  } else {
    setupClaudeWatchers(projectPath);
  }
  if (dirTargets.length > 0) {
    rearmTimer = setInterval(rearmTick, CONFIG_DIR_REARM_MS);
    rearmTimer.unref?.();
  }
}

export function stopConfigWatcher(): void {
  stopAll();
  currentWin = null;
  currentProjectPath = null;
  currentProviderId = null;
}
