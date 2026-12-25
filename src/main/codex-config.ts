import * as path from 'path';
import { homedir } from 'os';
import { readFileSafe } from './fs-utils';
import { dedupeByName, readAgentsFromDir, readSkillsFromDir } from './provider-config-utils';
import { tomlScalar, tomlTableHeader } from './toml-lines';
import type { McpServer, ProviderConfig } from '../shared/types';

function splitTomlSectionPath(sectionPath: string): string[] {
  const parts: string[] = [];
  let current = '';
  let quote = '';

  for (let i = 0; i < sectionPath.length; i++) {
    const char = sectionPath[i];
    if (quote ? char === quote : char === '"' || char === "'") {
      quote = quote ? '' : char;
      continue;
    }
    if (char === '.' && !quote) {
      if (current) parts.push(current);
      current = '';
      continue;
    }
    current += char;
  }

  if (current) parts.push(current);
  return parts;
}

/**
 * Parse the `[mcp_servers.*]` entries of a codex config.toml BODY (exported
 * for the remote twin: `remote-provider-config.ts` reads the file over the
 * provider-fs seam and parses the same content without a local file).
 */
export function parseMcpServersFromTomlContent(
  content: string,
  filePath: string,
  scope: 'user' | 'project',
): McpServer[] {
  const servers = new Map<string, McpServer>();
  let currentServerName: string | null = null;

  for (const rawLine of content.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;

    const header = tomlTableHeader(line);
    if (header !== null) {
      const sectionPath = splitTomlSectionPath(header);
      currentServerName = sectionPath[0] === 'mcp_servers' && sectionPath[1] ? sectionPath[1] : null;
      if (currentServerName && !servers.has(currentServerName)) {
        servers.set(currentServerName, {
          name: currentServerName,
          url: '',
          status: 'configured',
          scope,
          filePath,
        });
      }
      continue;
    }

    if (!currentServerName) continue;
    const eqIndex = line.indexOf('=');
    if (eqIndex === -1) continue;

    const key = line.slice(0, eqIndex).trim();
    const value = tomlScalar(line.slice(eqIndex + 1));
    if (key !== 'url' && key !== 'command') continue;

    const server = servers.get(currentServerName);
    if (!server) continue;
    if (!server.url || key === 'url') {
      server.url = value;
    }
  }

  return Array.from(servers.values()).filter(server => server.url);
}

function readMcpServersFromToml(filePath: string, scope: 'user' | 'project'): McpServer[] {
  const content = readFileSafe(filePath);
  if (!content) return [];
  return parseMcpServersFromTomlContent(content, filePath, scope);
}

export async function getCodexConfig(projectPath: string): Promise<ProviderConfig> {
  const codexDir = path.join(homedir(), '.codex');
  const projectCodexDir = path.join(projectPath, '.codex');

  const userMcp = readMcpServersFromToml(path.join(codexDir, 'config.toml'), 'user');
  const projectMcp = readMcpServersFromToml(path.join(projectCodexDir, 'config.toml'), 'project');

  const serverMap = new Map<string, McpServer>();
  for (const server of userMcp) serverMap.set(server.name, server);
  for (const server of projectMcp) serverMap.set(server.name, server);

  const agents = dedupeByName(
    readAgentsFromDir(path.join(codexDir, 'agents'), 'user'),
    readAgentsFromDir(path.join(projectCodexDir, 'agents'), 'project'),
  );

  // Codex today lists BOTH same-name project and user skills active (open
  // issue openai/codex#25324); user-first dedupe here is a FineVibe opinion,
  // not a CLI convention (OPEN-88).
  const skills = dedupeByName(
    readSkillsFromDir(path.join(codexDir, 'skills'), 'user'),
    readSkillsFromDir(path.join(projectCodexDir, 'skills'), 'project'),
  );

  return {
    mcpServers: Array.from(serverMap.values()),
    agents,
    skills,
    // The CLI's prompt/slash-command surface is UNVERIFIED — declared unread,
    // not "none configured".
    commands: [],
    unreadSections: ['commands'],
  };
}
