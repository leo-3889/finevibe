import * as fs from 'fs';
import * as path from 'path';
import { STATUS_DIR, SCRIPT_DIR } from './hook-status';
import { installEventScript, installHookScripts } from './hook-commands';
import { readFileSafe, readJsonSafe } from './fs-utils';
import { isWin, pythonBin } from './platform';
import { STDIN_UTF8_GUARD, pythonCommand } from '../shared/python';
import type { SettingsValidationResult, InspectorEventType } from '../shared/types';

type HookStatus = 'ready' | 'working' | 'completed';

export const COPILOT_HOOK_MARKER = '# finevibe-hook';
export const SESSION_ID_VAR = 'FINEVIBE_SESSION_ID';

const HOOK_FILENAME = 'finevibe-copilot-hooks.json';
// Repo-relative exclude entry for the hook file (OPEN-51): local to the
// user's clone, never committed, so the hook file stops showing up as
// untracked in their `git status` while FineVibe runs.
const EXCLUDE_ENTRY = `.github/hooks/${HOOK_FILENAME}`;
const EVENT_CAPTURE_SCRIPT = 'copilot_event_capture.py';

// Per https://docs.github.com/en/copilot/concepts/agents/cloud-agent/about-hooks
// Each Copilot hook event is mapped to a session status transition and an
// inspector event type consumed by the renderer timeline.
const COPILOT_EVENTS: Record<string, { status: HookStatus; type: InspectorEventType }> = {
  sessionStart:        { status: 'ready',     type: 'session_start' },
  userPromptSubmitted: { status: 'working',   type: 'user_prompt' },
  preToolUse:          { status: 'working',   type: 'pre_tool_use' },
  postToolUse:         { status: 'working',   type: 'tool_use' },
  errorOccurred:       { status: 'working',   type: 'tool_failure' },
  agentStop:           { status: 'completed', type: 'stop' },
  sessionEnd:          { status: 'completed', type: 'session_end' },
};

const EXPECTED_HOOK_EVENTS = Object.keys(COPILOT_EVENTS);

interface HookEntry {
  type?: string;
  bash?: string;
  powershell?: string;
  [key: string]: unknown;
}

type HooksConfig = Record<string, HookEntry[]>;

// The last project path we installed hooks for. validateSettings() is still
// called without a projectPath from some IPC paths, so we remember the last
// one here for the read fallback. For quit cleanup, `installedHookFiles` is
// the source of truth: hooks are installed per project, so a single "last"
// path would strand every earlier project's hook file (P2-98).
let lastProjectPath: string | null = null;

// Every project-scope hook file we wrote this session. Quit cleanup unlinks
// all of them, not just the most recent project.
const installedHookFiles = new Set<string>();

function hookFilePath(projectPath: string): string {
  return path.join(projectPath, '.github', 'hooks', HOOK_FILENAME);
}

/**
 * True when an event's entries include one of ours. The file sits in the project,
 * so a cloned repository can bring any JSON shape: a non-list event or a null entry
 * is "not ours", never a throw. The boot sweep reads this file in every known project.
 */
function hasIdeHook(entries: unknown): boolean {
  return Array.isArray(entries) && entries.some((h: Partial<HookEntry> | null) =>
    [h?.bash, h?.powershell].some((cmd) => typeof cmd === 'string' && cmd.includes(COPILOT_HOOK_MARKER)));
}

// The Python dispatcher script handles all six events. Dispatched by argv[1].
// Reads stdin JSON (Copilot hook payload), writes .status + .events keyed off
// $FINEVIBE_SESSION_ID, opportunistically captures the Copilot session ID into
// .sessionid, and for postToolUse failures / errorOccurred also writes a
// .toolfailure record.
//
// Payload shapes per https://docs.github.com/en/copilot/reference/hooks-configuration:
//   sessionStart        {timestamp, cwd, source, initialPrompt, sessionId?}
//   userPromptSubmitted {timestamp, cwd, prompt, sessionId?}
//   preToolUse          {timestamp, cwd, toolName, toolArgs, sessionId?}
//   postToolUse         {timestamp, cwd, toolName, toolArgs, toolResult, sessionId?}
//   errorOccurred       {timestamp, cwd, error:{message,name,stack}, sessionId?}
//   sessionEnd          {timestamp, cwd, reason, sessionId?}
// Some Copilot builds nest the payload under `input` / `data`, so the script
// checks all three shapes before deciding whether it can emit .sessionid.
//
// The hook subprocess still keys its sidecar files off the FineVibe session ID
// from CopilotProvider.buildEnv(), but when Copilot also includes its own
// session ID we persist that separately for resume/history support.
const EVENT_CAPTURE_SCRIPT_BODY = `import sys,json,os,time,random,string
${STDIN_UTF8_GUARD}try:
    d=json.load(sys.stdin)
except:
    d={}
try:
    event=sys.argv[1]
    etype=sys.argv[2]
    status=sys.argv[3]
    sid_var=sys.argv[4]
    status_dir=sys.argv[5]
    sid=os.environ.get(sid_var,'')
    if not sid:
        sys.exit(0)
    os.makedirs(status_dir,exist_ok=True)
    session_id = ''
    if isinstance(d.get('input'), dict):
        session_id = d['input'].get('sessionId','') or d['input'].get('session_id','')
    if (not session_id) and isinstance(d.get('data'), dict):
        session_id = d['data'].get('sessionId','') or d['data'].get('session_id','')
    if not session_id:
        session_id = d.get('sessionId','') or d.get('session_id','')
    if session_id:
        with open(os.path.join(status_dir,sid+'.sessionid'),'w') as f:
            f.write(session_id)
    if status != 'none':
        with open(os.path.join(status_dir,sid+'.status'),'w') as f:
            f.write(event+':'+status)
    e={'type':etype,'timestamp':int(time.time()*1000),'hookEvent':event}
    tn=d.get('toolName','')
    if tn:
        e['tool_name']=tn
    ta=d.get('toolArgs')
    if ta:
        if isinstance(ta,str):
            try:
                e['tool_input']=json.loads(ta)
            except:
                e['tool_input']={'raw':ta}
        elif isinstance(ta,dict):
            e['tool_input']=ta
    err=d.get('error')
    err_msg=''
    if isinstance(err,dict):
        err_msg=err.get('message','') or err.get('name','')
    elif isinstance(err,str):
        err_msg=err
    if err_msg:
        e['error']=err_msg
    cw=d.get('cwd','')
    if cw:
        e['cwd']=cw
    msg=d.get('prompt','') or d.get('initialPrompt','')
    if msg:
        e['message']=msg
    tr=d.get('toolResult')
    tr_error=''
    if isinstance(tr,dict):
        rt=tr.get('resultType','')
        if rt in ('failure','denied'):
            tr_error=tr.get('textResultForLlm','') or rt
    if tr_error and 'error' not in e:
        e['error']=tr_error
    with open(os.path.join(status_dir,sid+'.events'),'a') as f:
        f.write(json.dumps(e)+'\\n')
    needs_failure = (event=='errorOccurred' and err_msg) or (event=='postToolUse' and tr_error)
    if needs_failure and tn:
        sfx=''.join(random.choices(string.ascii_lowercase,k=6))
        with open(os.path.join(status_dir,sid+'-'+sfx+'.toolfailure'),'w') as f:
            json.dump({'tool_name':tn,'tool_input':e.get('tool_input',{}),'error':err_msg or tr_error},f)
except:
    sys.exit(0)
`;

function buildHookEntry(event: string): HookEntry {
  const { status, type } = COPILOT_EVENTS[event];
  const script = path.join(SCRIPT_DIR, EVENT_CAPTURE_SCRIPT).replace(/\\/g, '/');
  const statusDir = STATUS_DIR.replace(/\\/g, '/');
  // Hook subprocesses spawned by Copilot CLI inherit FINEVIBE_SESSION_ID from
  // the PTY env. The Python script reads argv[4] as the env var *name*.
  const argv = `"${event}" "${type}" "${status}" "${SESSION_ID_VAR}" "${statusDir}"`;
  // UTF-8 mode on Windows: Python <3.15 decodes stdin with the ANSI code
  // page, and a non-ASCII payload kills this script (see STDIN_UTF8_GUARD,
  // which the body carries for the POSIX side).
  const py = pythonCommand(pythonBin, isWin);
  const bash = `${py} "${script}" ${argv} ${COPILOT_HOOK_MARKER}`;
  // P2-23: PowerShell reads the same live `pythonBin` binding as bash — a
  // literal `python` here dies silently on installs where the interpreter
  // was re-pointed (py -3 launcher on Windows, probed candidate on POSIX).
  // PowerShell runs a quoted path only through its call operator.
  const powershell = `${py.startsWith("'") ? '& ' : ''}${py} "${script}" ${argv} ${COPILOT_HOOK_MARKER}`;
  return { type: 'command', bash, powershell };
}

function buildHooksConfig(): HooksConfig {
  const hooks: HooksConfig = {};
  for (const event of EXPECTED_HOOK_EVENTS) {
    hooks[event] = [buildHookEntry(event)];
  }
  return hooks;
}

// ---------------------------------------------------------------------------
// Installation
// ---------------------------------------------------------------------------

export function installCopilotHooks(projectPath?: string): void {
  const target = projectPath ?? lastProjectPath;
  if (!target) return; // no-op on boot before any project is active
  lastProjectPath = target;

  installHookScripts();
  installEventScript(EVENT_CAPTURE_SCRIPT, EVENT_CAPTURE_SCRIPT_BODY);

  const filePath = hookFilePath(target);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });

  const payload = {
    version: 1,
    hooks: buildHooksConfig(),
  };
  const serialized = JSON.stringify(payload, null, 2) + '\n';
  // Skip write when content is byte-identical — spawnPty calls this on every
  // Copilot session, and the payload is deterministic across spawns.
  if (readFileSafe(filePath) !== serialized) {
    fs.writeFileSync(filePath, serialized);
  }
  // Tracked for quit cleanup even when the write was skipped: the identical
  // on-disk content IS the payload we would have written, so it is managed.
  installedHookFiles.add(filePath);
  excludeHookFileFromGit(target);
}

/**
 * OPEN-51: add the hook file to the project's `.git/info/exclude` so it never
 * shows as untracked in the user's own repository. Local-only (the exclude
 * file is never committed), idempotent, and best-effort: a read-only repo or
 * a missing `.git` must not break the install. Only fires when the project
 * root IS a git repo with a real `.git` DIRECTORY (`<project>/.git`); a
 * worktree/submodule `.git` FILE is skipped - its exclude lives under the
 * main repo's `.git/worktrees/<name>/info/exclude`, not here.
 */
function excludeHookFileFromGit(projectPath: string): void {
  try {
    const gitDir = path.join(projectPath, '.git');
    let isGitDir = false;
    try {
      isGitDir = fs.statSync(gitDir).isDirectory();
    } catch {
      return; // no .git at all
    }
    if (!isGitDir) return; // .git file (worktree/submodule): not our exclude
    const infoDir = path.join(gitDir, 'info');
    const excludePath = path.join(infoDir, 'exclude');
    fs.mkdirSync(infoDir, { recursive: true });
    let current = '';
    try {
      current = fs.readFileSync(excludePath, 'utf8');
    } catch {
      // No exclude file yet: an empty baseline is fine.
    }
    const lines = current.split(/\r?\n/);
    if (lines.some((l) => l.trim() === EXCLUDE_ENTRY)) return;
    // A pre-existing exclude file without a trailing newline needs one before
    // our line, or the two merge into one bad pattern.
    const needsNewline = current.length > 0 && !current.endsWith('\n');
    fs.writeFileSync(excludePath, `${current}${needsNewline ? '\n' : ''}${EXCLUDE_ENTRY}\n`);
  } catch {
    // Best-effort: exclusion is a courtesy, the hooks still work without it.
  }
}

/**
 * OPEN-51 boot sweep: unlink Copilot hook files left behind by a crash or
 * kill (quit cleanup covers the normal path). Only files whose content
 * still carries our marker are touched — a user's own hooks at the same path
 * are theirs. Call with the known project paths; never throws.
 */
export function sweepStaleCopilotHooks(projectPaths: readonly string[]): void {
  for (const projectPath of projectPaths) {
    const filePath = hookFilePath(projectPath);
    if (!isManagedHookFile(filePath)) continue;
    try {
      fs.unlinkSync(filePath);
    } catch {
      // already gone / not removable: nothing to do at boot
    }
  }
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

export function validateCopilotHooks(projectPath?: string): SettingsValidationResult {
  const target = projectPath ?? lastProjectPath;
  const hookDetails: Record<string, boolean> = Object.fromEntries(
    EXPECTED_HOOK_EVENTS.map((e) => [e, false]),
  );

  if (!target) {
    return { statusLine: 'finevibe', hooks: 'missing', hookDetails };
  }

  const raw = readJsonSafe(hookFilePath(target));
  const hooks: HooksConfig = (raw?.hooks ?? {}) as HooksConfig;
  let found = 0;
  for (const event of EXPECTED_HOOK_EVENTS) {
    const installed = hasIdeHook(hooks[event]);
    hookDetails[event] = installed;
    if (installed) found++;
  }

  let status: SettingsValidationResult['hooks'] = 'missing';
  if (found === EXPECTED_HOOK_EVENTS.length) status = 'complete';
  else if (found > 0) status = 'partial';

  return { statusLine: 'finevibe', hooks: status, hookDetails };
}

// ---------------------------------------------------------------------------
// Cleanup
// ---------------------------------------------------------------------------

function isManagedHookFile(filePath: string): boolean {
  const raw = readJsonSafe(filePath);
  const hooks = (raw?.hooks ?? {}) as HooksConfig;
  // Same marker test the validation path uses: a file at our path whose
  // content was replaced with a user's own hooks is theirs, not ours to
  // unlink.
  return Object.values(hooks).some(hasIdeHook);
}

export function cleanupCopilotHooks(projectPath?: string): void {
  // P2-98: quit cleanup (no argument) unlinks EVERY project file written
  // this session — hooks are installed per project, so cleaning only the
  // most recent path strands the file in every other repo.
  const targets = projectPath ? [hookFilePath(projectPath)] : [...installedHookFiles];
  for (const filePath of targets) {
    installedHookFiles.delete(filePath);
    if (!isManagedHookFile(filePath)) continue;
    try {
      fs.unlinkSync(filePath);
    } catch {
      // already gone
    }
  }
}

/** @internal Test-only: reset module state */
export function _resetForTesting(): void {
  lastProjectPath = null;
  installedHookFiles.clear();
}
