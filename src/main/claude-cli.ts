import * as fs from 'fs';
import * as path from 'path';
import { homedir } from 'os';
import { STATUS_DIR, getStatusLineScriptPath } from './hook-status';
import { canonicalPath, readFileSafe, readJsonSafe, readDirSafe } from './fs-utils';
import { getKnownProjectPaths, loadState } from './store';
import { statusCmd as mkStatusCmd, stopStatusCmd as mkStopStatusCmd, captureSessionIdCmd as mkCaptureSessionIdCmd, captureToolFailureCmd as mkCaptureToolFailureCmd, installEventScript, wrapPythonHookCmd, installHookScripts, shQuote, STOP_STALE_MS } from './hook-commands';
import { parseFrontmatter, parseFrontmatterContent } from './frontmatter';
import { getSupportedHookEvents as computeSupportedHookEvents } from './claude-hook-versions';
import { getClaudeVersion, getClaudeVersionAsync } from './providers/claude-version';
import { resolveBinary, resolveBinaryAsync, type BinaryCache } from './providers/resolve-binary';
import { TOKEN_TRUNCATION_KEY, TOKEN_TRUNCATION_SENTINEL } from '../shared/constants';
import { pyLiteral, STDIN_UTF8_GUARD } from '../shared/python';
import { isWin } from './platform';
import type { McpServer, Agent, Skill, Command, ClaudeConfig, InspectorEvent, InspectorEventType } from '../shared/types';

export type { McpServer, Agent, Skill, Command, ClaudeConfig } from '../shared/types';

/** Read MCP servers from settings.json mcpServers key and .mcp.json files */
function readMcpServers(settingsPath: string, mcpJsonPath: string, scope: 'user' | 'project'): McpServer[] {
  const servers: McpServer[] = [];

  // Read from settings.json mcpServers
  const settings = readJsonSafe(settingsPath);
  if (settings && typeof settings.mcpServers === 'object' && settings.mcpServers !== null) {
    const mcpServers = settings.mcpServers as Record<string, unknown>;
    for (const [name, config] of Object.entries(mcpServers)) {
      // OPEN-111: a null/non-object entry (hand-edited or tool-truncated
      // config) threw at `cfg.url` and took the whole listing down with it;
      // skip just that entry. Same guard as readManagedMcpServers (OPEN-54).
      if (!config || typeof config !== 'object') continue;
      const cfg = config as Record<string, unknown>;
      const url = (cfg.url as string) || (cfg.command as string) || '';
      servers.push({ name, url, status: 'configured', scope, filePath: settingsPath });
    }
  }

  // Read from .mcp.json
  const mcpJson = readJsonSafe(mcpJsonPath);
  if (mcpJson && typeof mcpJson.mcpServers === 'object' && mcpJson.mcpServers !== null) {
    const mcpServers = mcpJson.mcpServers as Record<string, unknown>;
    const existingNames = new Set(servers.map(s => s.name));
    for (const [name, config] of Object.entries(mcpServers)) {
      if (existingNames.has(name)) continue;
      if (!config || typeof config !== 'object') continue; // OPEN-111
      const cfg = config as Record<string, unknown>;
      const url = (cfg.url as string) || (cfg.command as string) || '';
      servers.push({ name, url, status: 'configured', scope, filePath: mcpJsonPath });
    }
  }

  return servers;
}

/** Read agents from .md files in an agents directory */
function readAgentsFromDir(dirPath: string, scope: 'user' | 'project', category: 'plugin' | 'built-in'): Agent[] {
  const agents: Agent[] = [];
  for (const file of readDirSafe(dirPath)) {
    if (!file.endsWith('.md')) continue;
    const fm = parseFrontmatter(path.join(dirPath, file));
    if (fm.name) {
      agents.push({ name: fm.name, model: fm.model || '', category, scope, filePath: path.join(dirPath, file) });
    }
  }
  return agents;
}

/** Read agents from installed plugins */
function readPluginAgents(claudeDir: string): Agent[] {
  const installedPath = path.join(claudeDir, 'plugins', 'installed_plugins.json');
  const installed = readJsonSafe(installedPath);
  if (!installed || typeof installed.plugins !== 'object' || installed.plugins === null) return [];

  const agents: Agent[] = [];
  const plugins = installed.plugins as Record<string, Array<{ installPath: string; scope?: string }>>;
  const enabledPlugins = getEnabledPlugins(claudeDir);

  for (const [pluginId, versions] of Object.entries(plugins)) {
    if (!enabledPlugins.has(pluginId)) continue;
    for (const version of versions) {
      const agentsDir = path.join(version.installPath, 'agents');
      const scope = (version.scope as 'user' | 'project') || 'user';
      agents.push(...readAgentsFromDir(agentsDir, scope, 'plugin'));
    }
  }
  return agents;
}

/** Read skills from installed plugins */
function readPluginSkills(claudeDir: string): Skill[] {
  const installedPath = path.join(claudeDir, 'plugins', 'installed_plugins.json');
  const installed = readJsonSafe(installedPath);
  if (!installed || typeof installed.plugins !== 'object' || installed.plugins === null) return [];

  const skills: Skill[] = [];
  const plugins = installed.plugins as Record<string, Array<{ installPath: string; scope?: string }>>;
  const enabledPlugins = getEnabledPlugins(claudeDir);

  for (const [pluginId, versions] of Object.entries(plugins)) {
    if (!enabledPlugins.has(pluginId)) continue;
    for (const version of versions) {
      const scope = (version.scope as 'user' | 'project') || 'user';
      skills.push(...readSkillsFromDir(path.join(version.installPath, 'skills'), scope));
    }
  }
  return skills;
}

/** Read commands from .md files in a commands directory */
function readCommandsFromDir(dirPath: string, scope: 'user' | 'project'): Command[] {
  const commands: Command[] = [];
  for (const file of readDirSafe(dirPath)) {
    if (!file.endsWith('.md')) continue;
    const name = file.slice(0, -3);
    const fm = parseFrontmatter(path.join(dirPath, file));
    commands.push({ name, description: fm.description || '', scope, filePath: path.join(dirPath, file) });
  }
  return commands;
}

/** Read skills from a directory (user or project scope) */
function readSkillsFromDir(dirPath: string, scope: 'user' | 'project'): Skill[] {
  const skills: Skill[] = [];
  for (const skillName of readDirSafe(dirPath)) {
    const skillMd = path.join(dirPath, skillName, 'SKILL.md');
    // No SKILL.md, no skill: a stray README or .DS_Store sits here too.
    const content = readFileSafe(skillMd);
    if (content === null) continue;
    const fm = parseFrontmatterContent(content);
    skills.push({ name: fm.name || skillName, description: fm.description || '', scope, filePath: skillMd });
  }
  return skills;
}

/** Get set of enabled plugin IDs from user settings */
function getEnabledPlugins(claudeDir: string): Set<string> {
  const settings = readJsonSafe(path.join(claudeDir, 'settings.json'));
  if (!settings || typeof settings.enabledPlugins !== 'object' || settings.enabledPlugins === null) {
    return new Set();
  }
  const enabled = settings.enabledPlugins as Record<string, boolean>;
  return new Set(Object.entries(enabled).filter(([, v]) => v).map(([k]) => k));
}

/**
 * Hook-payload fields copied verbatim into an inspector event, when present.
 *
 * Every name here is taken from a per-event input schema in the Claude Code
 * hooks reference — an invented name costs nothing at write time and silently
 * renders a blank timeline row forever, which is exactly how `config_key`,
 * `question` and `answer` survived here for so long.
 *
 * `reason` is intentionally shared across events (SessionEnd and
 * PermissionDenied), which is safe because the consuming timeline branch is
 * selected by `ev.type`, not by field presence.
 *
 * Beware nested keys when reading the docs: an Elicitation example carries
 * `requested_schema.properties.username.type`, which reads like top-level
 * `type`/`username` fields. Neither exists. Elicitation's real discriminator is
 * `mode` ('form' | 'url').
 *
 * Deliberately NOT copied: `cwd` (a common field on every event, so it bloats
 * all 25 event types with a value that is constant per session),
 * `requested_schema` / `properties` (unbounded MCP JSON Schema),
 * `compact_summary` / `custom_instructions` (potentially huge),
 * `background_tasks` / `session_crons` (consumed by stop_status_writer.py).
 */
const INSPECTOR_FIELDS = [
  // tool events
  'duration_ms',
  // subagent + turn events
  'agent_id', 'agent_type', 'agent_transcript_path', 'last_assistant_message',
  // prompt / notification
  'prompt', 'message', 'title', 'notification_type',
  // lifecycle discriminators
  'reason', 'error_details',
  // tasks + teams
  'task_id', 'task_subject', 'teammate_name',
  // filesystem / config / worktree
  'worktree_path', 'file_path', 'event', 'new_cwd',
  // MCP elicitation
  'mcp_server_name', 'action',
] as const;

/**
 * Compile-time guard that every captured field has a home on `InspectorEvent`.
 * Hand-mirroring the two lists is what let `config_key`/`question`/`answer`
 * survive for months; this makes at least the internal half of that drift a
 * type error. (It cannot check the half that actually broke — whether the name
 * exists in Claude Code's payload — so the docblock above stays load-bearing.)
 */
const _inspectorFieldsAreTyped: readonly (keyof InspectorEvent)[] = INSPECTOR_FIELDS;
void _inspectorFieldsAreTyped;

/**
 * Cap on a copied string field. `last_assistant_message` arrives on every Stop
 * and SubagentStop and was previously written verbatim into `.events`, read
 * back whole, sent over IPC and held in the renderer — while the timeline only
 * ever displays 500 characters of it.
 */
const INSPECTOR_FIELD_MAX_CHARS = 2000;

/** Per-hook timeout (seconds) requested for SessionEnd. See its use site. */
const SESSION_END_TIMEOUT_SEC = 5;

/** Built-in tools that always wait on the user; see the PreToolUse status hook in installHooksOnly. */
export const USER_INTERACTION_TOOLS_MATCHER = 'AskUserQuestion|ExitPlanMode';

export const HOOK_MARKER = '# finevibe-hook';

/** The default Claude config dir (~/.claude). Profiles override this via CLAUDE_CONFIG_DIR. */
export function defaultClaudeDir(): string {
  return path.join(homedir(), '.claude');
}

/** Memo for the hook gate's binary lookup (a synchronous `where`/`which` when
 * cold). resolveBinary revalidates it against the live PATH and the file. */
const hookBinaryCache: BinaryCache = { path: null };

/**
 * Fill the caches getSupportedHookEvents reads, off the main thread. Boot calls
 * this before the (synchronous) hook install, which would otherwise block the
 * event loop on `where claude` and `claude --version`. A failed probe caches
 * nothing (P2-53), so the install then probes for itself as before.
 */
export async function warmSupportedHookEvents(): Promise<void> {
  await getClaudeVersionAsync(await resolveBinaryAsync('claude', hookBinaryCache));
}

/**
 * Return the set of Claude Code hook events supported by the currently
 * installed `claude` CLI binary. If the version cannot be detected, returns
 * the safe (empty) baseline so no unsupported hooks are written.
 */
export function getSupportedHookEvents(): Set<string> {
  const binary = resolveBinary('claude', hookBinaryCache);
  const version = getClaudeVersion(binary);
  return computeSupportedHookEvents(version);
}

interface HookHandler {
  type: string;
  command: string;
  /**
   * Per-hook timeout in seconds. Only set where the event's default is too
   * tight: SessionEnd hooks share a 1.5s budget, which a cold Python start can
   * blow through, and Claude Code raises the budget to the highest configured
   * per-hook timeout.
   */
  timeout?: number;
}

interface HookMatcherEntry {
  matcher: string;
  hooks: HookHandler[];
}

type HooksConfig = Record<string, HookMatcherEntry[]>;

function isIdeHook(h: HookHandler): boolean {
  return typeof h?.command === 'string' && h.command.includes(HOOK_MARKER);
}

/**
 * Read a JSON config file the caller is about to rewrite, and tell the two
 * very different states apart: `null` means the file is missing (legitimate —
 * the caller starts fresh), a throw means the file exists and cannot be
 * understood.
 *
 * P1-18: `readJsonSafe` answers `null` for a missing file, a syntax-broken
 * file and an unreadable file alike, and every installer here persists what it
 * read (`{ ...settings, hooks }` -> writeSettings). Collapsing a truncation, a
 * disk-full partial write or a hand-edit typo into "empty" rewrote the user's
 * settings.json as hooks + statusLine only — `model`, `env`, `mcpServers`,
 * `enabledPlugins` gone, no warning, nothing to recover them. So only ENOENT
 * starts fresh; every other failure aborts the install and leaves the file
 * untouched, the guard gemini-hooks.ts already carries.
 */
function readJsonForRewrite(filePath: string): Record<string, unknown> | null {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw new Error(`${filePath} could not be read; refusing to overwrite it`, { cause: err });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`${filePath} is not valid JSON; refusing to overwrite a corrupt config`, { cause: err });
  }
  // `[1,2]`, `"x"`, `null`: every caller spreads this value into an object,
  // which turns an array into indexed keys and a scalar into `{}` — the same
  // silent loss, so treat it as corrupt.
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${filePath} is not a JSON object; refusing to overwrite it`);
  }
  return parsed as Record<string, unknown>;
}

/**
 * Read and clean Claude settings, returning the settings object and cleaned hooks.
 * Throws when settings.json exists but cannot be understood: callers persist
 * what this returns, so a corrupt file must stop the install (P1-18).
 */
function prepareSettings(configDir: string = defaultClaudeDir()): { settings: Record<string, unknown>; cleaned: HooksConfig } {
  const settingsPath = path.join(configDir, 'settings.json');
  const settings = readJsonForRewrite(settingsPath) ?? {};

  const existingHooks: HooksConfig = (settings.hooks ?? {}) as HooksConfig;

  // Remove any previously-installed finevibe hooks from all event types
  const cleaned: HooksConfig = {};
  for (const [event, matchers] of Object.entries(existingHooks)) {
    if (!Array.isArray(matchers) || matchers.some((m) => m === null || typeof m !== 'object' || (m.hooks !== undefined && !Array.isArray(m.hooks)))) {
      throw new Error(`${settingsPath} has a malformed "${event}" hook entry; refusing to overwrite it`);
    }
    const filteredMatchers = matchers
      .map((m) => ({
        ...m,
        hooks: (m.hooks ?? []).filter((h) => !isIdeHook(h)),
      }))
      .filter((m) => m.hooks.length > 0);
    if (filteredMatchers.length > 0) {
      cleaned[event] = filteredMatchers;
    }
  }

  return { settings, cleaned };
}

/**
 * Write a user config file (settings.json, .claude.json) atomically,
 * mirroring store.ts writeStateAtomically:
 * payload -> sibling .tmp -> fsync -> rename. A plain writeFileSync can die
 * mid-write (crash, power loss) and leave a truncated settings.json; Claude
 * Code would then read - and rewrite - a half-written config, silently
 * losing the user's hooks. fsync before the rename matters: renaming an
 * unflushed temp file re-creates the same truncation window on crash.
 * P2-18: the MCP config writers route through here too — a crash mid-write
 * used to leave a .claude.json holding only the server being added, and the
 * next read collapsed it into every other server's definition.
 */
function writeJsonAtomically(targetPath: string, payload: string): void {
  // The temp file sits next to the target so the rename stays on one
  // filesystem (the atomicity guarantee).
  const tmpFile = targetPath + '.tmp';
  const buf = Buffer.from(payload, 'utf-8');
  // OPEN-54: the rename replaces the target's inode, so the tmp's mode is the
  // file's mode afterwards. Opened with the default 0o666 & umask, a private
  // 0600 `.claude.json` (MCP env values, tokens) came back group/world
  // readable on POSIX. Keep the target's permission bits; a new file starts
  // private. (Windows ignores all but the read-only bit.)
  let mode = 0o600;
  try { mode = fs.statSync(targetPath).mode & 0o777; } catch { /* new file */ }
  const fd = fs.openSync(tmpFile, 'w', mode);
  try {
    try {
      // openSync's mode is masked by the umask; set the exact bits.
      fs.fchmodSync(fd, mode);
      // fs.writeSync reports how many bytes it wrote and a single call is
      // allowed to stop short; keep writing from the offset it stopped at.
      // A descriptor that stops making progress aborts the write, so a
      // partial payload never reaches the rename.
      let offset = 0;
      while (offset < buf.length) {
        const written = fs.writeSync(fd, buf, offset);
        if (written <= 0) {
          throw new Error(`settings write stalled at ${offset}/${buf.length} bytes`);
        }
        offset += written;
      }
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmpFile, targetPath);
  } catch (err) {
    // A failed write must not leave a half-written `<target>.tmp` behind.
    try { fs.unlinkSync(tmpFile); } catch { /* never created or already renamed */ }
    throw err;
  }
}

function writeSettings(settings: Record<string, unknown>, configDir: string = defaultClaudeDir()): void {
  const settingsPath = path.join(configDir, 'settings.json');
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  writeJsonAtomically(settingsPath, JSON.stringify(settings, null, 2) + '\n');
}

/**
 * Install only the hooks portion of Claude Code settings (additive, non-destructive).
 * Pass `configDir` to target a profile's config dir instead of the default ~/.claude.
 */
export function installHooksOnly(configDir: string = defaultClaudeDir()): void {
  const { settings, cleaned } = prepareSettings(configDir);

  const supportedEvents = getSupportedHookEvents();

  // P1-13 fail-closed: an empty supported set is the version probe's
  // "undetectable" signal (a 3 s timeout on `claude --version`, an
  // unrecognized build) — NOT a CLI that supports no hook events. Writing in
  // that state is destructive: prepareSettings above already stripped every
  // FineVibe command from `cleaned` and the loops below add none back, so one
  // slow probe silently deletes the user's installed hooks and every Claude
  // session runs with zero status events. Leave settings.json untouched: the
  // settings guard reports the hooks 'missing', and the next install retries
  // the probe (P2-53 makes a failed probe retryable).
  if (supportedEvents.size === 0) return;

  installHookScripts();

  const statusCmd = (event: string, status: string) =>
    mkStatusCmd(event, status, 'CLAUDE_IDE_SESSION_ID', HOOK_MARKER);

  // Subagent-aware Stop status command: only writes 'completed' when no
  // subagents are in flight (the main agent fires spurious top-level Stop hooks
  // while waiting on parallel Task subagents). Reads the in-flight agent-id
  // registry (.subagents) maintained by captureEventCmd below.
  const stopStatusCmd = () => mkStopStatusCmd('CLAUDE_IDE_SESSION_ID', HOOK_MARKER);

  // Hook to capture Claude's session ID from the hook input JSON (stdin)
  const captureSessionIdCmd = mkCaptureSessionIdCmd('CLAUDE_IDE_SESSION_ID', HOOK_MARKER);

  // Hook to capture tool failure details (tool_name, tool_input, error) for missing-tool detection.
  // Uses a random suffix to avoid filename collisions when multiple tools fail rapidly.
  const captureToolFailureCmd = mkCaptureToolFailureCmd('CLAUDE_IDE_SESSION_ID', HOOK_MARKER);

  // Hook to capture inspector events (tool names, cost snapshots, timestamps) into a JSONL log.
  // Each hook event appends one JSON line to STATUS_DIR/{sessionId}.events
  const captureEventCmd = (hookEvent: string, eventType: string) => {
    // In-flight subagent registry, injected ONLY into the scripts for the four
    // events that affect it. All subagents share the parent's
    // CLAUDE_IDE_SESSION_ID, so a single <sid>.subagents file tracks the whole
    // session.
    //
    // FALLBACK. Claude Code now reports in-flight work directly on the Stop
    // payload as `background_tasks`, and stop_status_writer.py prefers it — but
    // consults this registry whenever that payload reports nothing holding, i.e.
    // an empty *or* absent `background_tasks`. An empty array is not proof of an
    // idle session (see the stop_status_writer.py comment in hook-commands.ts),
    // so the registry still has to be maintained on every CLI version.
    //
    // A SET of agent ids, not a counter. SubagentStart/SubagentStop stopped
    // pairing up: SubagentStart also fires when a subagent is resumed and each
    // time an in-process teammate handles a new message (a counter over-counts
    // → late completion), and SubagentStop also fires for Claude Code's own
    // internal agents — prompt suggestions, /btw — that never fired a start (a
    // counter under-counts → completion mid-orchestration). Keyed by agent_id, a
    // repeated start is idempotent and an unknown stop is a no-op. Each id
    // carries its own last-seen time so one hung entry ages out alone.
    //
    // The read-modify-write is NOT locked: parallel subagent lifecycle hooks
    // are separate processes and can race, so an entry may transiently be lost
    // or linger. That is tolerated by design — the renderer arms a completion
    // backstop whenever a Stop resolves to 'working' (see session-activity.ts),
    // and a lingering entry ages out after STOP_STALE_MS.
    // One shape for the three per-agent mutations: load the registry, run a
    // one-line `body` that sets `_dirty` when it changed something, and save.
    // A pre-registry {"n":count,"t":ms} file (written by the previous version)
    // is carried over as placeholder ids, so an upgrade mid-orchestration cannot
    // drop a live count; no SubagentStop matches them, so they simply age out.
    // Entries past STOP_STALE_MS are pruned on every write — the Stop writer
    // already ignores them, and a lost SubagentStop must not grow the file for
    // the rest of the session.
    const withRegistry = (body: string) => `
_a=d.get("agent_id")
if _a:
 _a=str(_a)
 _sf=os.path.join(status_dir,sid+".subagents")
 _now=int(time.time()*1000)
 try:
  with open(_sf) as _f:
   _c=json.load(_f)
  _ids=_c.get("ids")
  if not isinstance(_ids,dict):
   _ids={"legacy-%d"%_i:int(_c.get("t",0)) for _i in range(int(_c.get("n",0)))}
 except:
  _ids={}
 _dirty=False
 ${body}
 if _dirty:
  _ids={_k:_v for _k,_v in _ids.items() if _now-int(_v)<${STOP_STALE_MS}}
  with open(_sf,"w") as _f:
   json.dump({"ids":_ids},_f)`;
    let counterSnippet = '';
    if (hookEvent === 'SubagentStart') {
      counterSnippet = withRegistry('_ids[_a]=_now;_dirty=True');
    } else if (hookEvent === 'SubagentStop') {
      // Pop only an id we saw start; an internal agent's stop is a no-op.
      counterSnippet = withRegistry('_dirty=_ids.pop(_a,None) is not None');
    } else if (hookEvent === 'PostToolUse') {
      // A subagent's tool activity keeps its entry fresh so a slow-but-active
      // subagent never trips the Stop writer's staleness guard. Only refreshes
      // an id already registered — never creates the file for a plain session.
      counterSnippet = withRegistry('_dirty=_a in _ids\n if _dirty: _ids[_a]=_now');
    } else if (hookEvent === 'SessionStart') {
      // Reset the registry for a genuinely new/resumed/forked session. Skip
      // compaction (source=="compact"), which fires SessionStart mid-turn and
      // would drop live in-flight entries, causing a premature completion.
      // /clear starts over, so it also empties the background-task marker. A
      // fresh process needs nothing (cleanupSessionStatus deletes the file on
      // PTY exit), and a resume or fork may keep the process's tasks, so those
      // wait for the next Stop. Atomic and change-only, like the Stop writer.
      counterSnippet = `
if d.get("source")!="compact":
 with open(os.path.join(status_dir,sid+".subagents"),"w") as _f:
  json.dump({"ids":{}},_f)
if d.get("source")=="clear":
 _bp=os.path.join(status_dir,sid+".background")
 try:
  with open(_bp) as _f:
   _stale=_f.read()!=json.dumps({"tasks":[]})
 except:
  _stale=False
 if _stale:
  with open(_bp+".tmp","w") as _f:
   json.dump({"tasks":[]},_f)
  os.replace(_bp+".tmp",_bp)`;
    }
    // An oversized Read no longer fails: Claude Code truncates it and returns a
    // successful PostToolUse flagged with TOKEN_TRUNCATION_KEY. Detect that one
    // structured flag and synthesize the record large-file-detector.ts expects.
    // Gated here in TS rather than with a `"${hookEvent}"=="PostToolUse"` compare
    // inside the Python, so the other 24 scripts don't carry a dead branch.
    //
    // Scoped to tool_name == "Read" deliberately: a generic "capture every
    // tool_response" rule would mean a file write + fs event + IPC per tool call.
    const truncationSnippet = hookEvent === 'PostToolUse' ? `
if tn=="Read":
 _tr=d.get("tool_response")
 _fi=_tr.get("file") if isinstance(_tr,dict) else None
 if isinstance(_fi,dict) and _fi.get(${pyLiteral(TOKEN_TRUNCATION_KEY)}):
  import random,string as st
  _msg=${pyLiteral(TOKEN_TRUNCATION_SENTINEL)}+": read returned "+str(_fi.get("numLines",0))+" of "+str(_fi.get("totalLines",0))+" lines"
  sfx="".join(random.choices(st.ascii_lowercase,k=6))
  json.dump({"tool_name":tn,"tool_input":d.get("tool_input",{}),"error":_msg},open(os.path.join(status_dir,sid+"-"+sfx+".toolfailure"),"w"))` : '';

    const pyCode = `import sys,json,os,time
${STDIN_UTF8_GUARD}try:
 d=json.load(sys.stdin)
except:
 sys.exit(0)
sid=os.environ.get("CLAUDE_IDE_SESSION_ID","")
if not sid:
 sys.exit(0)
cs=d.get("cost",{})
cw=d.get("context_window",{})
e={"type":"${eventType}","timestamp":int(time.time()*1000),"hookEvent":"${hookEvent}"}
tn=d.get("tool_name","")
if tn:
 e["tool_name"]=tn
ti=d.get("tool_input")
# OPEN-113: tool_input used to be copied verbatim - a Write/Edit payload
# carries whole file contents, unbounded, into the .events log, over IPC and
# into renderer memory. The only consumer is the inspector's tool-detail
# expansion, which truncates its rendered JSON to 2000 chars anyway
# (createToolInputEl); nothing reads tool_input from search. Cap one level of
# string values with the same budget as every other copied field.
# ponytail: nested objects stay uncapped - no known consumer holds deep
# payloads; make this recursive only if one ever does.
if isinstance(ti,dict):
 e["tool_input"]={k:(v[:${INSPECTOR_FIELD_MAX_CHARS}]+"..." if isinstance(v,str) and len(v)>${INSPECTOR_FIELD_MAX_CHARS} else v) for k,v in ti.items()}
elif ti:
 e["tool_input"]=ti
er=d.get("error","")
if er:
 e["error"]=er
for fld in ${pyLiteral(INSPECTOR_FIELDS)}:
 if fld not in d:
  continue
 v=d[fld]
 if v is None or v=="" or v==[] or v=={}:
  continue
 if isinstance(v,str) and len(v)>${INSPECTOR_FIELD_MAX_CHARS}:
  v=v[:${INSPECTOR_FIELD_MAX_CHARS}]+"..."
 e[fld]=v
if cs:
 e["cost_snapshot"]={k:cs[k] for k in ("total_cost_usd","total_duration_ms") if k in cs}
if cw:
 tt=cw.get("total_input_tokens",0)+cw.get("total_output_tokens",0)
 e["context_snapshot"]={
  "total_tokens":tt,
  "context_window_size":cw.get("context_window_size",200000),
  "used_percentage":cw.get("used_percentage",0)
 }
status_dir=${pyLiteral(STATUS_DIR)}${truncationSnippet}${counterSnippet}
with open(os.path.join(status_dir,sid+".events"),"a") as f:
 f.write(json.dumps(e)+"\\n")
`;
    const scriptName = `claude_event_${hookEvent}.py`;
    installEventScript(scriptName, pyCode);
    return wrapPythonHookCmd(scriptName, HOOK_MARKER);
  };

  // Add our hooks for each event type
  const ideEvents: Record<string, string> = {
    SessionStart: 'ready',
    UserPromptSubmit: 'working',
    PostToolUse: 'working',
    // A failed tool still means the turn is running. This writer is statusCmd,
    // a plain `sh -c echo` that cannot read stdin, so it also writes 'working'
    // for an is_interrupt (user-abort) failure; the renderer's interrupt latch
    // swallows that (see session-activity.ts, `interrupted` guard).
    PostToolUseFailure: 'working',
    Stop: 'completed',
    StopFailure: 'waiting',
    PermissionRequest: 'input',
    // An MCP server's form or URL prompt blocks the turn on the user exactly
    // like a permission prompt does, but fires no PermissionRequest.
    Elicitation: 'input',
    ElicitationResult: 'working',
  };

  const eventTypeMap: Record<string, InspectorEventType> = {
    SessionStart: 'session_start',
    UserPromptSubmit: 'user_prompt',
    PostToolUse: 'tool_use',
    PostToolUseFailure: 'tool_failure',
    Stop: 'stop',
    StopFailure: 'stop_failure',
    PermissionRequest: 'permission_request',
    Elicitation: 'elicitation',
    ElicitationResult: 'elicitation_result',
  };

  for (const [event, status] of Object.entries(ideEvents)) {
    if (!supportedEvents.has(event)) continue;
    const existing = cleaned[event] ?? [];
    // Stop fires spuriously each time the main agent pauses on parallel
    // subagents; use the subagent-aware writer when the in-flight agent-id
    // registry is maintained (SubagentStart supported). Older CLIs keep the
    // naive Stop->completed path.
    const useStopWriter = event === 'Stop' && supportedEvents.has('SubagentStart');
    const statusCommand = useStopWriter ? stopStatusCmd() : statusCmd(event, status);
    const hooks: HookHandler[] = [{ type: 'command', command: statusCommand }];
    // Capture Claude session ID on session start and prompt submission
    if (event === 'SessionStart' || event === 'UserPromptSubmit') {
      hooks.push({ type: 'command', command: captureSessionIdCmd });
    }
    // Capture tool failure details for missing-tool detection
    if (event === 'PostToolUseFailure') {
      hooks.push({ type: 'command', command: captureToolFailureCmd });
    }
    // Capture inspector event log for session inspection
    hooks.push({ type: 'command', command: captureEventCmd(event, eventTypeMap[event]) });
    existing.push({
      matcher: '',
      hooks,
    });
    cleaned[event] = existing;
  }

  // AskUserQuestion and ExitPlanMode always stop for the user, in every
  // permission mode, but the docs don't promise a PermissionRequest for them
  // (in bypassPermissions/auto mode nothing else would flip the session to
  // 'input'). A matcher-scoped status writer on PreToolUse covers that without
  // reading stdin; when PermissionRequest does fire too, both write 'input'.
  // The answer lands as the tool's PostToolUse, which flips back to 'working'.
  if (supportedEvents.has('PreToolUse')) {
    (cleaned.PreToolUse ??= []).push({
      matcher: USER_INTERACTION_TOOLS_MATCHER,
      hooks: [{ type: 'command', command: statusCmd('PreToolUse', 'input') }],
    });
  }

  // Inspector-only hooks: log to .events file without changing session status
  const inspectorOnlyEvents: Record<string, InspectorEventType> = {
    PreToolUse: 'pre_tool_use',
    PermissionDenied: 'permission_denied',
    SubagentStart: 'subagent_start',
    SubagentStop: 'subagent_stop',
    Notification: 'notification',
    PreCompact: 'pre_compact',
    PostCompact: 'post_compact',
    SessionEnd: 'session_end',
    TaskCreated: 'task_created',
    TaskCompleted: 'task_completed',
    // WorktreeCreate intentionally omitted: CC >= 2.1.50 treats it as a
    // path-replacement hook that must create the worktree and print the path.
    // An observer hook breaks worktree creation; let CC's built-in handler run.
    WorktreeRemove: 'worktree_remove',
    CwdChanged: 'cwd_changed',
    FileChanged: 'file_changed',
    ConfigChange: 'config_change',
    InstructionsLoaded: 'instructions_loaded',
    TeammateIdle: 'teammate_idle',
  };

  for (const [event, eventType] of Object.entries(inspectorOnlyEvents)) {
    if (!supportedEvents.has(event)) continue;
    const existing = cleaned[event] ?? [];
    const handler: HookHandler = { type: 'command', command: captureEventCmd(event, eventType) };
    // SessionEnd hooks share a 1.5s budget by default — tight enough that a
    // cold Python start (notably on Windows) can miss it and silently drop the
    // final event. Claude Code raises the budget to the highest configured
    // per-hook timeout, so asking for 5s buys headroom without delaying exit:
    // the budget is a ceiling, not a wait.
    if (event === 'SessionEnd') handler.timeout = SESSION_END_TIMEOUT_SEC;
    existing.push({ matcher: '', hooks: [handler] });
    cleaned[event] = existing;
  }

  settings.hooks = cleaned;
  writeSettings(settings, configDir);
}

/**
 * Install only the statusLine setting (exclusive — overwrites any existing value).
 * Pass `configDir` to target a profile's config dir instead of the default ~/.claude.
 */
export function installStatusLine(configDir: string = defaultClaudeDir()): void {
  const settingsPath = path.join(configDir, 'settings.json');
  // P1-18: a corrupt settings.json aborts here. The write below persists
  // this object, so collapsing the read failure would replace the user's
  // whole config with a statusLine-only file.
  const settings = readJsonForRewrite(settingsPath) ?? {};

  // Claude Code runs the statusLine command through a shell, so the raw
  // path broke on the first space — `/Users/John Smith/.finevibe/...` and
  // every `C:\Users\...`-style install under a spaced profile name failed
  // to launch the script at all (cost/context/title silently dead). Same
  // quoting conventions as hook commands: POSIX single-quote escaping via
  // shQuote, cmd.exe double quotes.
  const scriptPath = getStatusLineScriptPath();
  settings.statusLine = {
    type: 'command',
    command: isWin ? `"${scriptPath}"` : shQuote(scriptPath),
  };

  writeSettings(settings, configDir);
}

/**
 * Install both hooks and statusLine unconditionally (legacy convenience function).
 */
export function installHooks(): void {
  installHooksOnly();
  installStatusLine();
}

/**
 * The `projects` key of ~/.claude.json for a path. On Windows Claude Code writes
 * `C:/work/app`, while FineVibe's own project paths have backslashes: looked up as
 * they are, they miss the project's servers and file a new one where Claude Code
 * never reads. An existing key with other letter case is the same folder.
 */
function claudeProjectKey(projects: Record<string, unknown>, projectPath: string): string {
  if (!isWin) return projectPath;
  const key = projectPath.replace(/\\/g, '/');
  if (Object.hasOwn(projects, key)) return key;
  const lower = key.toLowerCase();
  return Object.keys(projects).find((k) => k.toLowerCase() === lower) ?? key;
}

/** Read MCP servers from ~/.claude.json (where `claude mcp add` stores them) */
function readMcpFromClaudeJson(filePath: string, projectPath?: string): McpServer[] {
  const json = readJsonSafe(filePath);
  if (!json) return [];
  const servers: McpServer[] = [];

  // Top-level mcpServers → user scope
  if (typeof json.mcpServers === 'object' && json.mcpServers !== null) {
    for (const [name, config] of Object.entries(json.mcpServers as Record<string, unknown>)) {
      if (!config || typeof config !== 'object') continue; // OPEN-111
      const cfg = config as Record<string, unknown>;
      const url = (cfg.url as string) || (cfg.command as string) || '';
      servers.push({ name, url, status: 'configured', scope: 'user', filePath });
    }
  }

  // Project-specific (local scope) servers stored under projects key
  if (projectPath && typeof json.projects === 'object' && json.projects !== null) {
    const projects = json.projects as Record<string, Record<string, unknown>>;
    const projectEntry = projects[claudeProjectKey(projects, projectPath)];
    if (projectEntry && typeof projectEntry.mcpServers === 'object' && projectEntry.mcpServers !== null) {
      for (const [name, config] of Object.entries(projectEntry.mcpServers as Record<string, unknown>)) {
        if (!config || typeof config !== 'object') continue; // OPEN-111
        const cfg = config as Record<string, unknown>;
        const url = (cfg.url as string) || (cfg.command as string) || '';
        servers.push({ name, url, status: 'configured', scope: 'project', filePath });
      }
    }
  }

  return servers;
}

/** Read managed MCP servers from system-level config */
function readManagedMcpServers(): McpServer[] {
  const managedPath = process.platform === 'darwin'
    ? '/Library/Application Support/ClaudeCode/managed-mcp.json'
    : process.platform === 'win32'
      ? 'C:\\Program Files\\ClaudeCode\\managed-mcp.json'
      : '/etc/claude-code/managed-mcp.json';

  const json = readJsonSafe(managedPath);
  if (!json || typeof json.mcpServers !== 'object' || json.mcpServers === null) return [];

  const servers: McpServer[] = [];
  for (const [name, config] of Object.entries(json.mcpServers as Record<string, unknown>)) {
    // OPEN-54: a `null`/non-object entry in the admin-managed file threw at
    // `cfg.url` and emptied the whole listing; skip just that entry.
    if (!config || typeof config !== 'object') continue;
    const cfg = config as Record<string, unknown>;
    const url = (cfg.url as string) || (cfg.command as string) || '';
    servers.push({ name, url, status: 'configured', scope: 'user', filePath: managedPath });
  }
  return servers;
}

export type McpServerConfig =
  | { command: string; args?: string[]; env?: Record<string, string> }
  | { url: string };

/**
 * The config dirs the app itself hands out as a CLI config root. Shared gate:
 * `mcp:addServer` enforces it on its WRITE target, and the transcript READ
 * paths (claude-provider.getTranscriptPath, the pi/omp session-tree scans)
 * enforce it on renderer-supplied configDir too (P2-113).
 * `configDir`
 * arrives verbatim from the mcp:* IPC args and the write target is derived
 * from it, so an unvalidated value is an arbitrary-file-write sink: whatever
 * `<dir>/.claude.json` it names is read back as the MCP config of the next
 * CLI launched with that CLAUDE_CONFIG_DIR, which executes the servers in it.
 * Legitimate values are a stored profile's dir (`CLAUDE_CONFIG_DIR`) and dirs
 * inside a known project. Canonical compare: the renderer spells
 * the same dir with other casing, separators or a junction, and `path.resolve`
 * normalizes none of those.
 */
export function isManagedMcpConfigDir(configDir: string): boolean {
  const target = canonicalPath(configDir);
  const roots = [
    ...(loadState().profiles ?? []).map((p) => p.configDir),
    ...getKnownProjectPaths(),
  ];
  return roots.some((rootPath) => {
    const root = canonicalPath(rootPath);
    const rel = path.relative(root, target);
    return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
  });
}

/**
 * Add an MCP server to ~/.claude.json at user or project scope.
 */
export function addMcpServer(
  name: string,
  config: McpServerConfig,
  scope: 'user' | 'project',
  projectPath?: string,
  configDir?: string,
): void {
  // A profiled CLI (CLAUDE_CONFIG_DIR) reads its user-scope MCP store under
  // the profile dir; writing ~/.claude.json would land servers where that
  // CLI never looks.
  // Canonical allowlist: configDir is renderer-chosen.
  if (configDir && !isManagedMcpConfigDir(configDir)) {
    throw new Error(`Not a writable MCP config path: ${JSON.stringify(path.join(configDir, '.claude.json'))}`);
  }
  const filePath = configDir
    ? path.join(configDir, '.claude.json')
    : path.join(homedir(), '.claude.json');
  // P1-18 / P2-18: a corrupt .claude.json is not an empty one. The write
  // below persists this object, so collapsing a parse error into `{}` would
  // leave a config holding only the new server — every other MCP definition
  // and its env secrets gone. Only a missing file starts fresh.
  const json = readJsonForRewrite(filePath) ?? {};

  if (scope === 'project' && projectPath) {
    const projects = (json.projects ?? {}) as Record<string, Record<string, unknown>>;
    const key = claudeProjectKey(projects, projectPath);
    const entry = projects[key] ?? {};
    const servers = (entry.mcpServers ?? {}) as Record<string, unknown>;
    servers[name] = config;
    entry.mcpServers = servers;
    projects[key] = entry;
    json.projects = projects;
  } else {
    const servers = (json.mcpServers ?? {}) as Record<string, unknown>;
    servers[name] = config;
    json.mcpServers = servers;
  }

  writeJsonAtomically(filePath, JSON.stringify(json, null, 2) + '\n');
}

export async function getClaudeConfig(projectPath: string, configDir?: string): Promise<ClaudeConfig> {
  const home = homedir();
  // A profiled CLI (CLAUDE_CONFIG_DIR) keeps its whole user-scope tree under
  // the profile dir — settings, agents, skills, commands, MCP store. Reading
  // the default account's files shows/edits the wrong login's servers.
  const claudeDir = configDir ?? path.join(home, '.claude');

  // MCP Servers from multiple sources (matching Claude CLI resolution order)
  // 1. .claude.json in the user-scope tree (user + local scope — primary
  //    location for `claude mcp add`)
  const claudeJsonServers = readMcpFromClaudeJson(
    configDir ? path.join(configDir, '.claude.json') : path.join(home, '.claude.json'),
    projectPath,
  );
  // 2. ~/.claude/settings.json and ~/.mcp.json (legacy/additional user scope)
  const userServers = readMcpServers(
    path.join(claudeDir, 'settings.json'),
    configDir ? path.join(configDir, '.mcp.json') : path.join(home, '.mcp.json'),
    'user',
  );
  // 3. Project-level: .claude/settings.json and .mcp.json
  const projectServers = readMcpServers(
    path.join(projectPath, '.claude', 'settings.json'),
    path.join(projectPath, '.mcp.json'),
    'project',
  );
  // 4. System-managed servers
  const managedServers = readManagedMcpServers();

  // Deduplicate: local/project servers override user servers by name
  const serverMap = new Map<string, McpServer>();
  for (const s of managedServers) serverMap.set(s.name, s);
  for (const s of userServers) serverMap.set(s.name, s);
  for (const s of claudeJsonServers) serverMap.set(s.name, s);
  for (const s of projectServers) serverMap.set(s.name, s);
  const mcpServers = Array.from(serverMap.values());

  // Agents
  const pluginAgents = readPluginAgents(claudeDir);
  const userAgents = readAgentsFromDir(path.join(claudeDir, 'agents'), 'user', 'plugin');
  const projectAgents = readAgentsFromDir(path.join(projectPath, '.claude', 'agents'), 'project', 'plugin');

  const agentNames = new Set<string>();
  const agents: Agent[] = [];
  for (const list of [pluginAgents, userAgents, projectAgents]) {
    for (const a of list) {
      if (!agentNames.has(a.name)) {
        agentNames.add(a.name);
        agents.push(a);
      }
    }
  }

  // Skills
  const pluginSkills = readPluginSkills(claudeDir);
  const userSkills = readSkillsFromDir(path.join(claudeDir, 'skills'), 'user');
  const projectSkills = readSkillsFromDir(path.join(projectPath, '.claude', 'skills'), 'project');

  const skillNames = new Set<string>();
  const skills: Skill[] = [];
  for (const list of [pluginSkills, userSkills, projectSkills]) {
    for (const s of list) {
      if (!skillNames.has(s.name)) {
        skillNames.add(s.name);
        skills.push(s);
      }
    }
  }

  // Commands
  const userCommands = readCommandsFromDir(path.join(claudeDir, 'commands'), 'user');
  const projectCommands = readCommandsFromDir(path.join(projectPath, '.claude', 'commands'), 'project');

  const commandNames = new Set<string>();
  const commands: Command[] = [];
  // Project commands override user commands
  for (const list of [projectCommands, userCommands]) {
    for (const c of list) {
      if (!commandNames.has(c.name)) {
        commandNames.add(c.name);
        commands.push(c);
      }
    }
  }

  return { mcpServers, agents, skills, commands };
}
