import * as fs from 'fs';
import * as path from 'path';
import { homedir } from 'os';
import { STATUS_DIR } from './hook-status';
import { statusCmd as mkStatusCmd, captureSessionIdCmd as mkCaptureSessionIdCmd, installEventScript, wrapPythonHookCmd, installHookScripts } from './hook-commands';
import { readFileSafe, readJsonSafe } from './fs-utils';
import { cleanHooks, hasIdeHook, type HookHandler, type HooksConfig } from './hooks-utils';
import { tomlTableHeader } from './toml-lines';
import type { InspectorEventType, SettingsValidationResult } from '../shared/types';
import { pyLiteral, STDIN_UTF8_GUARD } from '../shared/python';

export const CODEX_HOOK_MARKER = '# finevibe-hook';

const CODEX_DIR = path.join(homedir(), '.codex');
const HOOKS_JSON_PATH = path.join(CODEX_DIR, 'hooks.json');
const CONFIG_TOML_PATH = path.join(CODEX_DIR, 'config.toml');

export const SESSION_ID_VAR = 'FINEVIBE_SESSION_ID';

/**
 * The flag line FineVibe writes. OPEN-54: the trailing TOML comment is the
 * ownership mark - cleanup strips only a line carrying it, so a user's own
 * `codex_hooks = true` survives every FineVibe quit, and a flag FineVibe
 * wrote before a crash is still recognised as FineVibe's on the next quit.
 */
const FLAG_LINE = `codex_hooks = true ${CODEX_HOOK_MARKER}`;

const EXPECTED_HOOK_EVENTS = ['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'Stop'];

// ---------------------------------------------------------------------------
// Feature flag
// ---------------------------------------------------------------------------

function isCodexHooksFeatureEnabled(): boolean {
  const content = readFileSafe(CONFIG_TOML_PATH);
  if (!content) return false;

  let inFeatures = false;
  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    const header = tomlTableHeader(line);
    if (header !== null) {
      inFeatures = header === 'features';
      continue;
    }
    if (inFeatures && /^codex_hooks\s*=\s*true/.test(trimmed)) {
      return true;
    }
  }
  return false;
}

function ensureCodexHooksFeatureFlag(): void {
  fs.mkdirSync(CODEX_DIR, { recursive: true });

  const content = readFileSafe(CONFIG_TOML_PATH);
  if (!content) {
    fs.writeFileSync(CONFIG_TOML_PATH, `[features]\n${FLAG_LINE}\n`);
    return;
  }

  if (isCodexHooksFeatureEnabled()) return;

  const lines = content.split('\n');
  let featuresSectionIdx = -1;
  let codexHooksLineIdx = -1;

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    const header = tomlTableHeader(lines[i]);
    if (header === 'features') {
      featuresSectionIdx = i;
      continue;
    }
    if (featuresSectionIdx !== -1 && header !== null) {
      break; // entered next section
    }
    if (featuresSectionIdx !== -1 && /^codex_hooks\s*=/.test(trimmed)) {
      codexHooksLineIdx = i;
      break;
    }
  }

  if (codexHooksLineIdx === -1) {
    if (featuresSectionIdx === -1) {
      const trailing = content.endsWith('\n') ? '' : '\n';
      lines.push(`${trailing}[features]`, FLAG_LINE);
    } else {
      lines.splice(featuresSectionIdx + 1, 0, FLAG_LINE);
    }
  } else {
    lines[codexHooksLineIdx] = FLAG_LINE;
  }

  fs.writeFileSync(CONFIG_TOML_PATH, lines.join('\n'));
}

// Inverse of ensureCodexHooksFeatureFlag: `installCodexHooks` turns the
// feature on, so `cleanupCodexHooks` must turn it off - but only the line
// FineVibe wrote (FLAG_LINE's marker, OPEN-54); a flag the user set is
// theirs and stays. With FineVibe's
// hooks stripped, a lingering `codex_hooks = true` makes every remaining
// user hooks.json entry fire on each Codex run outside the app, and the
// user has no in-app way to switch the feature back off.
function removeCodexHooksFeatureFlag(): void {
  const content = readFileSafe(CONFIG_TOML_PATH);
  if (!content) return;

  const lines = content.split('\n');
  let featuresSectionIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    if (tomlTableHeader(lines[i]) === 'features') {
      featuresSectionIdx = i;
      break;
    }
  }
  if (featuresSectionIdx === -1) return;

  let nextSectionIdx = lines.length;
  for (let i = featuresSectionIdx + 1; i < lines.length; i++) {
    if (tomlTableHeader(lines[i]) !== null) {
      nextSectionIdx = i;
      break;
    }
  }

  const body = lines.slice(featuresSectionIdx + 1, nextSectionIdx);
  const isOurFlag = (line: string) => /^codex_hooks\s*=/.test(line.trim()) && line.includes(CODEX_HOOK_MARKER);
  if (!body.some(isOurFlag)) return;
  const sectionBody = body.filter((line) => !isOurFlag(line));
  // Keep the header only while the section still holds real content
  // (keys or comments — comments are the user's, never stripped). When
  // codex_hooks was the section's only entry, drop the empty header too.
  const hasContent = sectionBody.some((line) => line.trim() !== '');

  const out = [
    ...lines.slice(0, featuresSectionIdx),
    ...(hasContent ? [lines[featuresSectionIdx], ...sectionBody] : []),
    ...lines.slice(nextSectionIdx),
  ];
  fs.writeFileSync(CONFIG_TOML_PATH, out.join('\n'));
}

// ---------------------------------------------------------------------------
// Hook installation
// ---------------------------------------------------------------------------

export function installCodexHooks(): void {

  // P2-60/P1-18: `readJsonSafe` answers `null` for a missing, truncated and
  // unparseable hooks.json alike, and the write below persists what it reads
  // — collapsing a corrupt file into `{}` deletes every user-authored Codex
  // hook and every other top-level key, with nothing to recover them.
  // Mirror of the guard gemini-hooks.ts carries: only a missing file starts
  // fresh; a corrupt one aborts, leaving the file untouched, and validation
  // honestly reports the hooks as not installed.
  let raw: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(HOOKS_JSON_PATH, 'utf-8'));
    // `[1,2]`, `"x"`, `null`: the write below spreads this into an object,
    // the same silent loss — treat a non-object as corrupt.
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('not a JSON object');
    }
    raw = parsed as Record<string, unknown>;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      raw = {};
    } else {
      console.warn(`codex: ${HOOKS_JSON_PATH} is not valid JSON; hooks not installed over a corrupt config`);
      return;
    }
  }
  // After the hooks.json gate (OPEN-54): a corrupt file aborts the install,
  // and the feature flag must not be left on with no FineVibe hooks behind it.
  ensureCodexHooksFeatureFlag();
  const existingHooks: HooksConfig = (raw.hooks ?? {}) as HooksConfig;
  const cleaned = cleanHooks(existingHooks, CODEX_HOOK_MARKER);

  installHookScripts();

  const statusCmd = (event: string, status: string) =>
    mkStatusCmd(event, status, SESSION_ID_VAR, CODEX_HOOK_MARKER);

  const captureSessionIdCmd = mkCaptureSessionIdCmd(SESSION_ID_VAR, CODEX_HOOK_MARKER);

  const captureEventCmd = (hookEvent: string, eventType: string) => {
    const pyCode = `import sys,json,os,time
${STDIN_UTF8_GUARD}try:
 d=json.load(sys.stdin)
except:
 sys.exit(0)
sid=os.environ.get("${SESSION_ID_VAR}","")
if not sid:
 sys.exit(0)
e={"type":"${eventType}","timestamp":int(time.time()*1000),"hookEvent":"${hookEvent}"}
tn=d.get("tool_name","")
if tn:
 e["tool_name"]=tn
ti=d.get("tool_input")
if ti:
 e["tool_input"]=ti
for fld in ("session_id","cwd","model","turn_id"):
 v=d.get(fld,"")
 if v:
  e[fld]=v
status_dir=${pyLiteral(STATUS_DIR)}
with open(os.path.join(status_dir,sid+".events"),"a") as f:
 f.write(json.dumps(e)+"\\n")
`;
    const scriptName = `codex_event_${hookEvent}.py`;
    installEventScript(scriptName, pyCode);
    return wrapPythonHookCmd(scriptName, CODEX_HOOK_MARKER);
  };

  // Status-changing events
  const ideEvents: Record<string, string> = {
    SessionStart: 'ready',
    UserPromptSubmit: 'working',
    PostToolUse: 'working',
    Stop: 'completed',
  };

  const eventTypeMap: Record<string, InspectorEventType> = {
    SessionStart: 'session_start',
    UserPromptSubmit: 'user_prompt',
    PostToolUse: 'tool_use',
    Stop: 'stop',
  };

  for (const [event, status] of Object.entries(ideEvents)) {
    const existing = cleaned[event] ?? [];
    const hooks: HookHandler[] = [{ type: 'command', command: statusCmd(event, status) }];
    if (event === 'SessionStart' || event === 'UserPromptSubmit') {
      hooks.push({ type: 'command', command: captureSessionIdCmd });
    }
    hooks.push({ type: 'command', command: captureEventCmd(event, eventTypeMap[event]) });
    existing.push({ matcher: '', hooks });
    cleaned[event] = existing;
  }

  // Inspector-only events
  const inspectorOnlyEvents: Record<string, InspectorEventType> = {
    PreToolUse: 'pre_tool_use',
  };

  for (const [event, eventType] of Object.entries(inspectorOnlyEvents)) {
    const existing = cleaned[event] ?? [];
    existing.push({
      matcher: '',
      hooks: [{ type: 'command', command: captureEventCmd(event, eventType) }],
    });
    cleaned[event] = existing;
  }

  const output = { ...raw, hooks: cleaned };
  fs.writeFileSync(HOOKS_JSON_PATH, `${JSON.stringify(output, null, 2)}\n`);
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

export function validateCodexHooks(): SettingsValidationResult {
  if (!isCodexHooksFeatureEnabled()) {
    const hookDetails: Record<string, boolean> = Object.fromEntries(EXPECTED_HOOK_EVENTS.map(e => [e, false]));
    return { statusLine: 'finevibe', hooks: 'missing', hookDetails };
  }

  // Check hooks.json
  const raw = readJsonSafe(HOOKS_JSON_PATH);
  const existingHooks: HooksConfig = (raw?.hooks ?? {}) as HooksConfig;
  const hookDetails: Record<string, boolean> = Object.fromEntries(EXPECTED_HOOK_EVENTS.map(e => [e, false]));
  let found = 0;

  for (const event of EXPECTED_HOOK_EVENTS) {
    const installed = hasIdeHook(existingHooks[event], CODEX_HOOK_MARKER);
    hookDetails[event] = installed;
    if (installed) found++;
  }

  let hooks: SettingsValidationResult['hooks'] = 'missing';
  if (found === EXPECTED_HOOK_EVENTS.length) {
    hooks = 'complete';
  } else if (found > 0) {
    hooks = 'partial';
  }

  return { statusLine: 'finevibe', hooks, hookDetails };
}

// ---------------------------------------------------------------------------
// Cleanup
// ---------------------------------------------------------------------------

export function cleanupCodexHooks(): void {
  // Strip the feature flag first: it lives in config.toml and must be
  // removed even when hooks.json is already gone (P2-61).
  removeCodexHooksFeatureFlag();

  const raw = readJsonSafe(HOOKS_JSON_PATH);
  if (!raw) return;

  const config = raw as Record<string, unknown>;
  const existingHooks: HooksConfig = (config.hooks ?? {}) as HooksConfig;
  const cleaned = cleanHooks(existingHooks, CODEX_HOOK_MARKER);

  if (Object.keys(cleaned).length === 0) {
    delete config.hooks;
  } else {
    config.hooks = cleaned;
  }

  fs.writeFileSync(HOOKS_JSON_PATH, `${JSON.stringify(config, null, 2)}\n`);
}
