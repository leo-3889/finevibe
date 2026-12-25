import * as path from 'path';
import { homedir } from 'os';
import { readDirSafe, readFileSafe } from './fs-utils';
import { dedupeByName, readAgentsFromDir, readMcpServersFromJson } from './provider-config-utils';
import type { Command, McpServer, ProviderConfig } from '../shared/types';

/**
 * The `description` value of a Gemini command TOML file, on one line: plain or
 * single-quoted, leading indentation and a trailing `# comment` tolerated.
 */
const COMMAND_DESC_RE = /^\s*description\s*=\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)')\s*(?:#.*)?$/m;

/**
 * Read Gemini CLI custom commands (`*.toml`, one file per command) from a
 * directory: name is the basename minus `.toml`, description the TOML
 * `description` line when present.
 */
function readCommandsFromTomlDir(dirPath: string, scope: 'user' | 'project'): Command[] {
  const commands: Command[] = [];
  for (const file of readDirSafe(dirPath)) {
    if (!file.endsWith('.toml')) continue;
    const filePath = path.join(dirPath, file);
    const content = readFileSafe(filePath);
    if (content === null) continue;
    const desc = content.match(COMMAND_DESC_RE);
    commands.push({
      name: file.slice(0, -'.toml'.length),
      description: (desc?.[1] ?? desc?.[2] ?? '').replace(/\\"/g, '"'),
      scope,
      filePath,
    });
  }
  return commands;
}

export async function getGeminiConfig(projectPath: string): Promise<ProviderConfig> {
  const geminiDir = path.join(homedir(), '.gemini');
  const projectGeminiDir = path.join(projectPath, '.gemini');

  const userMcp = readMcpServersFromJson(path.join(geminiDir, 'settings.json'), 'user');
  const projectMcp = readMcpServersFromJson(path.join(projectGeminiDir, 'settings.json'), 'project');

  const serverMap = new Map<string, McpServer>();
  for (const server of userMcp) serverMap.set(server.name, server);
  for (const server of projectMcp) serverMap.set(server.name, server);

  return {
    mcpServers: Array.from(serverMap.values()),
    agents: dedupeByName(
      readAgentsFromDir(path.join(geminiDir, 'agents'), 'user'),
      readAgentsFromDir(path.join(projectGeminiDir, 'agents'), 'project'),
    ),
    // Gemini CLI has no skills concept — declared unread, not "none configured".
    skills: [],
    commands: dedupeByName(
      // Gemini docs: on a name collision the PROJECT command always wins
      // (geminicli.com/docs/cli/custom-commands, 'File locations and precedence').
      readCommandsFromTomlDir(path.join(projectGeminiDir, 'commands'), 'project'),
      readCommandsFromTomlDir(path.join(geminiDir, 'commands'), 'user'),
    ),
    unreadSections: ['skills'],
  };
}
