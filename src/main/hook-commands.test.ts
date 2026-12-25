import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';

vi.mock('fs', () => ({
  mkdirSync: vi.fn(),
  writeFileSync: vi.fn(),
}));

import * as fs from 'fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { stopStatusCmd, installHookScripts, STOP_STALE_MS } from './hook-commands';
import { STATUS_DIR } from './hook-status';
import { pythonBin, isWin, setPythonBin } from './platform';

// `fs` is mocked module-wide above; the executed-script suite below needs the
// real thing to stage a temp dir and read back what the hook wrote.
const realFs = await vi.importActual<typeof import('node:fs')>('node:fs');

// P2-75: probe interpreters the way the app does, not just the module-load
// `pythonBin` binding: on Windows the bare `python` alias can be the Store
// stub (exits 9009) while the `py -3` launcher works — exactly the bug class
// this file's header comment documents — and the old gate spawned only
// `pythonBin`, so the behaviour suite skipped there and reported green.
// Candidates mirror prerequisites.checkPythonAvailable() (win: python alias,
// then py -3 launcher) and platform.ts's module-load probe (POSIX: python3,
// /usr/bin/python3, python). The winner is pinned with setPythonBin so the
// hook-command construction tests assert against the same live binding the
// app embeds in hooks. Resolved at collection time so describe.runIf sees it.
interface ResolvedPython { cmd: string; args: string[] }
function resolvePython(): ResolvedPython | null {
  const candidates: [string, string[]][] = isWin
    ? [['python', []], ['py', ['-3']]]
    : [['python3', []], ['/usr/bin/python3', []], ['python', []]];
  for (const [cmd, args] of candidates) {
    if (spawnSync(cmd, [...args, '-c', 'pass'], { timeout: 3000, windowsHide: true }).status === 0) {
      setPythonBin([cmd, ...args].join(' '));
      return { cmd, args };
    }
  }
  return null;
}
const python = resolvePython();
if (!python) {
  // Loud skip (P2-75): this is the ONLY skip left — a machine with NO usable
  // interpreter at all, where the app's own python hooks cannot run either.
  // CI win32/linux runners always have python, so the gate there is always green-by-execution.
  console.warn(
    '[hook-commands.test] SKIPPING stop_status_writer.py behaviour suite: no usable python ' +
    '(probed python, py -3, python3, /usr/bin/python3). The load-bearing completion-detection ' +
    'table (P2-75) is NOT verified on this machine.',
  );
}

const HOOK_MARKER = '# finevibe-hook';

describe('statusCmd interpreter pinning', () => {
  // Regression: the Windows branch used to emit bare `python`, the Store
  // stub on many machines — every event:status hook died silently while
  // Stop/cost hooks (which use pythonBin) kept working.
  it('invokes the pinned pythonBin, never bare python, on Windows', async () => {
    vi.resetModules();
    vi.doMock('./platform', async (importOriginal) => {
      const actual = await importOriginal<typeof import('./platform')>();
      return { ...actual, isWin: true, pythonBin: 'py -3' };
    });
    try {
      const { statusCmd } = await import('./hook-commands');
      const cmd = statusCmd('UserPromptSubmit', 'working', 'SID', HOOK_MARKER);
      // -X utf8 rides between the pinned interpreter and the script path
      // (UTF-8 stdin fix: Python <3.15 decodes sys.stdin with the ANSI code
      // page; a non-ASCII payload killed every capture on Windows).
      expect(cmd.startsWith('py -3 -X utf8 "')).toBe(true);
      expect(cmd.startsWith('python ')).toBe(false);
    } finally {
      vi.doUnmock('./platform');
      vi.resetModules();
    }
  });

  it('quotes event, status, session var and marker in positional order on Windows', async () => {
    vi.resetModules();
    vi.doMock('./platform', async (importOriginal) => {
      const actual = await importOriginal<typeof import('./platform')>();
      return { ...actual, isWin: true, pythonBin: 'py -3' };
    });
    try {
      const { statusCmd } = await import('./hook-commands');
      const cmd = statusCmd('UserPromptSubmit', 'working', 'SID', HOOK_MARKER);
      // status_writer.py parses argv positionally with every field quoted; a
      // shape drift silently kills every event:status hook.
      const m = cmd.match(/^py -3 -X utf8 "([^"]+)" "([^"]+)" "([^"]+)" "([^"]+)" "([^"]+)" "([^"]*)"$/);
      expect(m, `unparsable command shape: ${cmd}`).not.toBeNull();
      expect(m![1].endsWith('/status_writer.py')).toBe(true);
      expect(m![2]).toBe('UserPromptSubmit');
      expect(m![3]).toBe('working');
      expect(m![4]).toBe('SID');
      expect(m![5]).toContain('finevibe');
      expect(m![6]).toBe(HOOK_MARKER);
    } finally {
      vi.doUnmock('./platform');
      vi.resetModules();
    }
  });

  it('emits the sh -c mkdir/echo pipeline on the POSIX branch', async () => {
    vi.resetModules();
    vi.doMock('./platform', async (importOriginal) => {
      const actual = await importOriginal<typeof import('./platform')>();
      return { ...actual, isWin: false };
    });
    try {
      const { statusCmd } = await import('./hook-commands');
      const cmd = statusCmd('Stop', 'completed', 'SID', HOOK_MARKER);
      // No python on this branch — it must not mention an interpreter at all.
      // P2-78: every interpolated path is single-quoted inside, and the whole
      // inner command is single-quoted for the outer sh — each inner quote
      // arrives escaped as '\''.
      expect(cmd.startsWith(`sh -c 'mkdir -p `)).toBe(true);
      expect(cmd).toContain(`&& echo '\\''Stop:completed'\\'' > `);
      // `$SID` — the CLI expands the session-var name at hook runtime, inside
      // double quotes so a spaced session id cannot split the filename.
      expect(cmd).toContain(`'"$SID.status`);
      expect(cmd.trimEnd().endsWith(`${HOOK_MARKER}'`)).toBe(true);
      expect(cmd).not.toContain('python');
    } finally {
      vi.doUnmock('./platform');
      vi.resetModules();
    }
  });
});

/**
 * Unwrap the outer `sh -c '<escaped>'` layer the generator emits, restoring
 * the inner command the hook's sh runs (each inner `'` escaped as '\'').
 */
function shBody(cmd: string): string {
  const prefix = `sh -c '`;
  expect(cmd.startsWith(prefix), cmd).toBe(true);
  expect(cmd.endsWith(`'`), cmd).toBe(true);
  return cmd.slice(prefix.length, -1).replace(/'\\''/g, `'`);
}
describe('statusCmd POSIX atomic write', () => {
  // hook-status.ts re-reads a .status file only when its mtime CHANGES and
  // validates the content against a 4-value allowlist. `echo > file` truncates
  // the target first, so on a coarse-mtime filesystem (1 s tmpfs, HFS+) the
  // truncate and the final write share one mtime tick: a poll that samples the
  // file mid-write records the truncate's mtime, rejects the empty content,
  // and never re-reads the finished value — the status transition is dropped
  // forever. The generator must therefore write a temp name and rename.
  async function posixStatusCmd(event: string, status: string): Promise<string> {
    vi.resetModules();
    vi.doMock('./platform', async (importOriginal) => {
      const actual = await importOriginal<typeof import('./platform')>();
      return { ...actual, isWin: false };
    });
    try {
      const { statusCmd } = await import('./hook-commands');
      return statusCmd(event, status, 'SID', HOOK_MARKER);
    } finally {
      vi.doUnmock('./platform');
      vi.resetModules();
    }
  }

  it('redirects into a .status.tmp name, never the watched file', async () => {
    const body = shBody(await posixStatusCmd('UserPromptSubmit', 'working'));
    const redirects = body.match(/>\s*[^&]+/g) ?? [];
    expect(redirects.length).toBe(1);
    expect(redirects[0]!.trim().endsWith(`'"$SID.status.tmp"`)).toBe(true);
  });

  it('renames the temp file into place inside the same directory', async () => {
    const body = shBody(await posixStatusCmd('UserPromptSubmit', 'working'));
    expect(body).toContain('&& mv ');
    const mv = body.match(/mv (\S+) (\S+)/);
    expect(mv, `no mv in: ${body}`).not.toBeNull();
    expect(mv![1].endsWith(`'"$SID.status.tmp"`)).toBe(true);
    expect(mv![2].endsWith(`'"$SID.status"`)).toBe(true);
    // Same directory: a cross-directory mv is not atomic.
    expect(mv![1].replace(/\.tmp(")$/, '$1')).toBe(mv![2]);
  });

  it.runIf(!isWin)('leaves exactly one watched file with the allowlisted value', async () => {
    const body = shBody(await posixStatusCmd('Stop', 'completed'));
    const sid = `finevibe-atomic-${process.pid}`;
    // The watched file lives under the generator's own STATUS_DIR.
    const target = path.join(STATUS_DIR, `${sid}.status`);
    const tmpName = `${target}.tmp`;
    realFs.rmSync(target, { force: true });
    realFs.rmSync(tmpName, { force: true });
    try {
      const res = spawnSync('sh', ['-c', body], {
        env: { ...process.env, SID: sid },
        encoding: 'utf8',
      });
      expect(res.status, res.stderr).toBe(0);
      // The consumer trims and splits on the first colon, then allowlists the
      // status; anything else is silently dropped.
      expect(realFs.readFileSync(target, 'utf8').trim()).toBe('Stop:completed');
      expect(realFs.existsSync(tmpName)).toBe(false);
    } finally {
      realFs.rmSync(target, { force: true });
      realFs.rmSync(tmpName, { force: true });
    }
  });
});
describe('statusCmd POSIX quoting (P2-78)', () => {
  // STATUS_DIR is path.join(os.tmpdir(), 'finevibe'), so a user-set TMPDIR
  // with a space word-split the unquoted interpolations and one with an
  // apostrophe broke the outer `sh -c '...'` quoting — mkdir -p failed, the
  // redirect wrote a stray file, every event:status hook died silently.
  // Fake os.tmpdir() BEFORE the module graph computes STATUS_DIR, then run
  // the real generator on it.
  async function posixStatusCmdWithTmpdir(tmpdir: string): Promise<{ cmd: string; dir: string }> {
    vi.resetModules();
    vi.doMock('./platform', async (importOriginal) => {
      const actual = await importOriginal<typeof import('./platform')>();
      return { ...actual, isWin: false };
    });
    vi.doMock('os', async (importOriginal) => {
      const actual = await importOriginal<typeof import('node:os')>();
      return { ...actual, tmpdir: () => tmpdir };
    });
    try {
      const { statusCmd } = await import('./hook-commands');
      return { cmd: statusCmd('Stop', 'completed', 'SID', HOOK_MARKER), dir: path.join(tmpdir, process.getuid ? `finevibe-${process.getuid()}` : 'finevibe') };
    } finally {
      vi.doUnmock('./platform');
      vi.doUnmock('os');
      vi.resetModules();
    }
  }

  // Golden string: single quotes with '\'' escaping — the same convention as
  // quoteShellPath (renderer/components/terminal-utils.ts). The session var
  // and its suffix ride in a double-quoted segment outside the path quotes
  // (adjacent quoted segments concatenate); the whole inner command is then
  // single-quoted for the outer sh -c, escaping the inner quotes one layer
  // deeper.
  function expectedQuotedCmd(dir: string): string {
    const q = (p: string) => `'${p.replace(/'/g, `'\\''`)}'`;
    const inner =
      `mkdir -p ${q(dir)} && echo ${q('Stop:completed')} > ` +
      `${q(`${dir}/`)}"$SID.status.tmp" && mv ${q(`${dir}/`)}"$SID.status.tmp" ` +
      `${q(`${dir}/`)}"$SID.status" ${HOOK_MARKER}`;
    return `sh -c ${q(inner)}`;
  }

  it('emits the exact quoted command for a tmpdir containing a space', async () => {
    const base = path.join(os.tmpdir(), 'we ird base');
    const { cmd, dir } = await posixStatusCmdWithTmpdir(base);
    expect(cmd).toBe(expectedQuotedCmd(dir));
    // Eyeball anchor: the spaced dir survives as ONE quoted word.
    expect(shBody(cmd)).toContain(`mkdir -p '${dir}'`);
  });

  it('emits the exact quoted command for a tmpdir containing a space and an apostrophe', async () => {
    const base = path.join(os.tmpdir(), `we ird's base`);
    const { cmd, dir } = await posixStatusCmdWithTmpdir(base);
    expect(cmd).toBe(expectedQuotedCmd(dir));
    // The apostrophe inside the path is escaped '\'' at the inner layer.
    expect(shBody(cmd)).toContain(`mkdir -p '${dir.replace(/'/g, `'\\''`)}'`);
  });

  it.runIf(!isWin)('executes the full generated command in a real sh with a hostile tmpdir', async () => {
    // Stages a real directory named like a hostile TMPDIR and runs the
    // complete generated string (outer wrapper included) the way the CLI's
    // shell does; the unquoted command died on this line with a syntax error.
    const base = realFs.mkdtempSync(path.join(os.tmpdir(), `finevibe-we ird's-`));
    const { cmd, dir } = await posixStatusCmdWithTmpdir(base);
    const sid = `finevibe-quote-${process.pid}`;
    const target = path.join(dir, `${sid}.status`);
    try {
      const res = spawnSync('sh', ['-c', cmd], {
        env: { ...process.env, SID: sid },
        encoding: 'utf8',
      });
      expect(res.status, res.stderr).toBe(0);
      expect(realFs.readFileSync(target, 'utf8').trim()).toBe('Stop:completed');
      expect(realFs.existsSync(`${target}.tmp`)).toBe(false);
    } finally {
      realFs.rmSync(base, { recursive: true, force: true });
    }
  });
});

/**
 * Source of a script that installHookScripts() wrote, by filename.
 *
 * installHookScripts() is guarded by a module-level `scriptsInstalled` flag, so
 * only the first call actually writes. That's fine because the fs mock's call
 * list accumulates for the lifetime of the module — but it does mean this
 * helper would break if a global `clearMocks` were ever turned on in
 * vitest.config.ts.
 */
function installedScript(name: string): string {
  installHookScripts();
  const writes = vi.mocked(fs.writeFileSync).mock.calls.map(([p, code]) => [String(p), String(code)] as const);
  const hit = writes.find(([p]) => p.endsWith(name));
  expect(hit, `${name} was not installed`).toBeDefined();
  return hit![1];
}

describe('stopStatusCmd', () => {
  it('builds a python command invoking stop_status_writer.py with the expected argv', () => {
    const cmd = stopStatusCmd('CLAUDE_IDE_SESSION_ID', HOOK_MARKER);

    expect(cmd).toContain('stop_status_writer.py');
    expect(cmd).toContain('CLAUDE_IDE_SESSION_ID');
    expect(cmd).toContain('finevibe'); // STATUS_DIR path segment
    // The staleness window rides in the script body, not in argv: the script
    // channel cannot diverge from the command shape and survives a skipped or
    // failed settings.json rewrite (probe-failure early return before
    // installHookScripts, EACCES). Boot-time installHooksOnly refreshes both
    // the command and the script.
    expect(cmd).not.toContain(String(STOP_STALE_MS));
    // Marker is passed as the last quoted argv so isIdeHook recognizes it.
    expect(cmd.trimEnd().endsWith(`"${HOOK_MARKER}"`)).toBe(true);
  });

  it('defaults the staleness window to 60 minutes (OPEN-STATUS-4)', () => {
    expect(STOP_STALE_MS).toBe(3600000);
  });

  // The resolvePython() probe above (and the behaviour suite below) only skips
  // EXECUTING the script. These construction assertions run on every machine:
  // the interpreter-pinning/quoting/argv-order contract is what the statusCmd
  // bug class violated, so it must never be environment-optional.
  it('invokes exactly the pinned pythonBin binding, never bare python', () => {
    const cmd = stopStatusCmd('CLAUDE_IDE_SESSION_ID', HOOK_MARKER);
    // Hooks must spawn the LIVE pythonBin binding — whatever
    // prerequisites.checkPythonAvailable() repointed to on this machine.
    const prefix = isWin ? `${pythonBin} -X utf8 "` : `${pythonBin} "`;
    expect(cmd.startsWith(prefix)).toBe(true);
    if (pythonBin !== 'python') expect(cmd.startsWith('python ')).toBe(false);
  });

  it('quotes every argv field in the positional order the writer parses', () => {
    const cmd = stopStatusCmd('CLAUDE_IDE_SESSION_ID', HOOK_MARKER);
    const esc = pythonBin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // The generator quotes EVERY field. The anchored ^...$ pins argv to
    // exactly four quoted fields (script, sid var, dir, marker) in the
    // writer's parse order; a fifth token fails. The staleness window is
    // baked into the script body, never passed as a numeric argv.
    const m = cmd.match(new RegExp(`^${esc} ${isWin ? '-X utf8 ' : ''}"([^"]+)" "([^"]+)" "([^"]+)" "([^"]*)"$`));
    expect(m, `unparsable command shape: ${cmd}`).not.toBeNull();
    // Script resolved under SCRIPT_DIR, slashes normalized for sh/python.
    expect(m![1].endsWith('/stop_status_writer.py')).toBe(true);
    expect(m![2]).toBe('CLAUDE_IDE_SESSION_ID');
    expect(m![3]).toBe(m![3].replace(/\\/g, '/')); // status dir normalized
    expect(m![3]).toContain('finevibe');
    expect(m![4]).toBe(HOOK_MARKER);
  });

  it('embeds the staleness window in the installed script body', () => {
    // installHookScripts() rewrites SCRIPT_DIR/stop_status_writer.py on every
    // launch, so a window change reaches existing installs even when a
    // settings.json rewrite was skipped (probe-failure early return or
    // EACCES); boot-time installHooksOnly refreshes the command too.
    expect(installedScript('stop_status_writer.py')).toContain('stale_ms=3600000');
  });
});

describe('installHookScripts', () => {
  it('status_writer.py creates the status dir before its first write (OPEN-155)', () => {
    const body = installedScript('status_writer.py');
    const makedirs = body.indexOf('os.makedirs(status_dir,exist_ok=True)');
    const open = body.indexOf("open(os.path.join(status_dir");
    expect(makedirs, body).toBeGreaterThan(-1);
    expect(open, body).toBeGreaterThan(makedirs);
  });

  it('stop_status_writer.py coerces registry timestamps per entry (OPEN-156)', () => {
    const body = installedScript('stop_status_writer.py');
    // One malformed or null timestamp must not sink the whole scan into the
    // except branch (which reads idle and could fire a false completion):
    // bad entries are skipped, valid ones still count.
    expect(body).toContain('try: ms=int(v)');
    expect(body).toContain('except: continue');
    expect(body).not.toContain('any(now-int(v)');
  });

  it('installs a background-task-aware stop_status_writer.py', () => {
    const body = installedScript('stop_status_writer.py');

    // Prefers the Stop payload's own in-flight report...
    expect(body).toContain('background_tasks');
    expect(body).toContain('isinstance(bt,list)');
    // ...and keeps the legacy counter as the absent-key fallback.
    expect(body).toContain('.subagents');
    expect(body).toContain("'Stop:'+status");
    // Belt-and-suspenders against a mislabeled subagent stop.
    expect(body).toContain("hook_event_name')=='SubagentStop'");
    // A /loop session always has a pending cron; consulting it would mean the
    // session never reports completed.
    expect(body).not.toContain('session_crons');
  });

  it('skips a user-abort failure in tool_failure_capture.py', () => {
    const body = installedScript('tool_failure_capture.py');

    expect(body).toContain("not d.get('is_interrupt')");
    // An empty error can never match either detector, so don't write the file.
    expect(body).toContain('and err and');
  });
});

describe('UTF-8 stdin layers', () => {
  // Windows (layers a+b of the UTF-8 fix): every generated python invocation
  // must pass -X utf8, and every script that reads stdin must reconfigure
  // sys.stdin to UTF-8 before its first read. One mocked-win import covers
  // all five command generators.
  async function winCommands(): Promise<string[]> {
    vi.resetModules();
    vi.doMock('./platform', async (importOriginal) => {
      const actual = await importOriginal<typeof import('./platform')>();
      return { ...actual, isWin: true, pythonBin: 'py -3' };
    });
    try {
      const m = await import('./hook-commands');
      return [
        m.statusCmd('Stop', 'completed', 'SID', HOOK_MARKER),
        m.stopStatusCmd('SID', HOOK_MARKER),
        m.captureSessionIdCmd('SID', HOOK_MARKER),
        m.captureToolFailureCmd('SID', HOOK_MARKER),
        m.wrapPythonHookCmd('claude_event_Stop.py', HOOK_MARKER),
      ];
    } finally {
      vi.doUnmock('./platform');
      vi.resetModules();
    }
  }

  it('every Windows python command passes -X utf8 right after the interpreter', async () => {
    for (const cmd of await winCommands()) {
      expect(cmd, cmd).toMatch(/^py -3 -X utf8 "/);
    }
  });

  it('POSIX commands carry no -X utf8 (POSIX stdin decodes per locale env)', async () => {
    vi.resetModules();
    vi.doMock('./platform', async (importOriginal) => {
      const actual = await importOriginal<typeof import('./platform')>();
      return { ...actual, isWin: false };
    });
    try {
      const m = await import('./hook-commands');
      for (const cmd of [
        m.stopStatusCmd('SID', HOOK_MARKER),
        m.captureSessionIdCmd('SID', HOOK_MARKER),
        m.captureToolFailureCmd('SID', HOOK_MARKER),
        m.wrapPythonHookCmd('claude_event_Stop.py', HOOK_MARKER),
      ]) {
        expect(cmd, cmd).not.toContain('-X utf8');
      }
    } finally {
      vi.doUnmock('./platform');
      vi.resetModules();
    }
  });

  it('every stdin-reading script reconfigures stdin before json.load(sys.stdin)', () => {
    for (const name of ['stop_status_writer.py', 'session_id_capture.py', 'tool_failure_capture.py']) {
      const body = installedScript(name);
      const guard = body.indexOf('sys.stdin.reconfigure(encoding="utf-8")');
      const read = body.indexOf('json.load(sys.stdin)');
      expect(guard, `${name} has no UTF-8 guard`).not.toBe(-1);
      expect(read, `${name} has no stdin read`).not.toBe(-1);
      expect(guard, `${name} reads stdin before reconfiguring`).toBeLessThan(read);
      expect(body.startsWith('import sys'), `${name} guard precedes the sys import`).toBe(true);
    }
  });

});
// The Stop writer's decision table is the load-bearing part of completion
// detection, and asserting on its source text can't tell a correct branch from
// a typo'd one. Run the real script the way Claude Code does: payload on stdin,
// assert the .status file it leaves behind.
// Runs on every machine with any usable interpreter (see resolvePython above);
// the loud console.warn fires when even that fails (P2-75).
describe.runIf(python !== null)('stop_status_writer.py behaviour', () => {
  const SID = 'finevibe-test-session';
  const py = python!; // narrowed by runIf; assertion is compile-time only
  let dir: string;
  let script: string;

  // Staged in beforeAll, not the describe body: Vitest executes the body even
  // for a skipped suite, but not its hooks — so building the temp dir inline
  // would leak one directory per run on a CI image without python.
  beforeAll(() => {
    dir = realFs.mkdtempSync(path.join(os.tmpdir(), 'finevibe-stop-'));
    script = path.join(dir, 'stop_status_writer.py');
    realFs.writeFileSync(script, installedScript('stop_status_writer.py'));
  });

  afterAll(() => {
    if (dir) realFs.rmSync(dir, { recursive: true, force: true });
  });

  /** Run the writer with `payload` on stdin and return the status it wrote. */
  function run(payload: unknown, counter?: { n: number; t: number } | { ids: Record<string, number> }): string {
    const counterPath = path.join(dir, `${SID}.subagents`);
    realFs.rmSync(counterPath, { force: true });
    if (counter) realFs.writeFileSync(counterPath, JSON.stringify(counter));

    const statusPath = path.join(dir, `${SID}.status`);
    realFs.rmSync(statusPath, { force: true });

    const res = spawnSync(py.cmd, [...py.args, script, 'CLAUDE_IDE_SESSION_ID', dir], {
      input: JSON.stringify(payload),
      env: { ...process.env, CLAUDE_IDE_SESSION_ID: SID },
      encoding: 'utf8',
    });
    expect(res.status, res.stderr).toBe(0);
    return realFs.readFileSync(statusPath, 'utf8');
  }

  const base = { hook_event_name: 'Stop', session_id: 'abc' };
  const fresh = () => ({ ids: { a1: Date.now() } });

  it('completes when the payload and the counter both report nothing in flight', () => {
    expect(run({ ...base, background_tasks: [], session_crons: [] })).toBe('Stop:completed');
  });

  it('holds working while a subagent is in flight', () => {
    const bt = [{ id: '1', type: 'subagent', status: 'running', agent_type: 'Explore' }];
    expect(run({ ...base, background_tasks: bt })).toBe('Stop:working');
  });

  it('holds working for teammate and workflow tasks too', () => {
    for (const type of ['teammate', 'workflow']) {
      expect(run({ ...base, background_tasks: [{ id: '1', type, status: 'running' }] })).toBe('Stop:working');
    }
  });

  it('completes despite a backgrounded shell — the turn is over', () => {
    const bt = [{ id: '1', type: 'shell', status: 'running', command: 'tail -f log' }];
    expect(run({ ...base, background_tasks: bt })).toBe('Stop:completed');
  });

  it('ignores a subagent already in a terminal state', () => {
    const bt = [{ id: '1', type: 'subagent', status: 'completed' }];
    expect(run({ ...base, background_tasks: bt })).toBe('Stop:completed');
  });

  it('completes with a pending cron so a /loop session is not wedged', () => {
    const crons = [{ id: 'c1', schedule: '0 9 * * *', recurring: true, prompt: 'check' }];
    expect(run({ ...base, background_tasks: [], session_crons: crons })).toBe('Stop:completed');
  });

  // An empty array means "nothing in flight"; an absent key means the CLI is
  // too old (or the registry is unreachable) and the counter must decide.
  it('falls back to the registry when background_tasks is absent', () => {
    expect(run(base, fresh())).toBe('Stop:working');
    expect(run(base, { ids: {} })).toBe('Stop:completed');
    // A stale entry must not wedge the session forever...
    expect(run(base, { ids: { a1: Date.now() - STOP_STALE_MS - 1000 } })).toBe('Stop:completed');
    // ...but it cannot hide a fresh one beside it.
    expect(run(base, { ids: { a1: Date.now() - STOP_STALE_MS - 1000, a2: Date.now() } })).toBe('Stop:working');
  });

  // A subagent registry entry refreshes only on the child's own PostToolUse,
  // so one long tool call ages an entry out under a short window and the Stop
  // writer then reports completed while the child still runs (OPEN-STATUS-4).
  it('holds working for an 11-minute-old entry but completes past 60 minutes', () => {
    expect(run(base, { ids: { a1: Date.now() - 11 * 60 * 1000 } })).toBe('Stop:working');
    expect(run(base, { ids: { a1: Date.now() - 61 * 60 * 1000 } })).toBe('Stop:completed');
  });

  // A pre-registry {n,t} file left by the previous version must still hold the
  // session, or upgrading mid-orchestration would fire a false completion.
  it('still honours a legacy {n,t} counter file', () => {
    expect(run(base, { n: 1, t: Date.now() })).toBe('Stop:working');
    expect(run(base, { n: 0, t: Date.now() })).toBe('Stop:completed');
    expect(run(base, { n: 1, t: Date.now() - STOP_STALE_MS - 1000 })).toBe('Stop:completed');
  });

  // An empty array is NOT proof of an idle session: the CLI filters the list on
  // an isBackgrounded flag that freshly-dispatched foreground subagents don't
  // carry yet, so a spurious Stop can report [] with subagents still running.
  // Falling back to the counter costs at most a late notification (bounded by
  // the renderer backstop); trusting [] fires a completion mid-orchestration.
  it('does not treat an empty background_tasks as proof the session is idle', () => {
    expect(run({ ...base, background_tasks: [] }, fresh())).toBe('Stop:working');
  });

  it('still completes on an empty background_tasks once the registry agrees', () => {
    expect(run({ ...base, background_tasks: [] }, { ids: {} })).toBe('Stop:completed');
  });

  it('never completes the parent for a Stop fired inside a subagent', () => {
    expect(run({ ...base, background_tasks: [], agent_id: 'a1', agent_type: 'Explore' })).toBe('Stop:working');
    expect(run({ ...base, hook_event_name: 'SubagentStop', background_tasks: [] })).toBe('Stop:working');
  });

  // agent_type is also set on the MAIN thread of a `--claude --agent x` session
  // (agent_id is not), so keying on it would wedge such a session in 'working'
  // until the 10-minute renderer backstop fired.
  it('completes a --agent session, where agent_type is set without agent_id', () => {
    expect(run({ ...base, background_tasks: [], agent_type: 'reviewer' })).toBe('Stop:completed');
  });

  describe('background-task marker', () => {
    const bgPath = () => path.join(dir, `${SID}.background`);
    const readBg = () => JSON.parse(realFs.readFileSync(bgPath(), 'utf8'));
    const shell = { id: '1', type: 'shell', status: 'running', description: 'npm run dev' };

    it('lists shells, monitors and MCP tasks, but not subagents, finished or internal tasks', () => {
      realFs.rmSync(bgPath(), { force: true });
      const bt = [
        shell,
        { id: '2', type: 'monitor', status: 'running', command: 'tail -f build.log' },
        { id: '3', type: 'monitor', status: 'running', description: 'deploy events', server: 'ci', tool: 'watch' },
        { id: '4', type: 'MCP task', status: 'running', description: 'index repo' },
        { id: '5', type: 'shell', status: 'completed', description: 'done already' },
        // Claude Code's ambient artifact watcher: a monitor with no command or server.
        { id: '6', type: 'monitor', status: 'running', description: 'live updates for artifact https://claude.ai/artifact/x (re-armed on session resume)' },
        // Internal or remote work, and a type this writer has never heard of.
        { id: '7', type: 'cloud session', status: 'running', description: 'remote' },
        { id: '8', type: 'dream', status: 'running', description: 'memory consolidation' },
        { id: '9', type: 'auto-mode scan', status: 'running', description: 'scan' },
        { id: '10', type: 'something new', status: 'running', description: 'future' },
      ];
      expect(run({ ...base, background_tasks: bt })).toBe('Stop:completed');
      expect(readBg()).toEqual({ tasks: [
        { type: 'shell', description: 'npm run dev' },
        { type: 'monitor', description: 'tail -f build.log' },
        { type: 'monitor', description: 'deploy events' },
        { type: 'mcp task', description: 'index repo' },
      ] });

      // Alongside a subagent the session holds working, and the shell is still listed.
      run({ ...base, background_tasks: [shell, { id: '4', type: 'subagent', status: 'running' }] });
      expect(readBg()).toEqual({ tasks: [{ type: 'shell', description: 'npm run dev' }] });
    });

    it('clears the marker once the list empties', () => {
      run({ ...base, background_tasks: [shell] });
      run({ ...base, background_tasks: [] }, { ids: {} });
      expect(readBg()).toEqual({ tasks: [] });
    });

    it('writes no file for a session that never had background work', () => {
      realFs.rmSync(bgPath(), { force: true });
      run({ ...base, background_tasks: [] }, { ids: {} });
      expect(realFs.existsSync(bgPath())).toBe(false);
    });

    it('leaves the marker alone when the payload has no list, or the Stop is a subagent\'s', () => {
      run({ ...base, background_tasks: [shell] });
      run(base, { ids: {} });
      run({ ...base, background_tasks: [], agent_id: 'a1' });
      expect(readBg().tasks).toHaveLength(1);
    });
  });

  // OPEN-112: the .status write is atomic (tmp + os.replace) like the
  // .background write above it: a coarse-mtime reader must never sample a
  // truncated intermediate, and the temp must not survive.
  it('writes .status atomically and leaves no .tmp behind', () => {
    const statusPath = path.join(dir, `${SID}.status`);
    const tmpPath = `${statusPath}.tmp`;
    realFs.rmSync(tmpPath, { force: true });
    expect(run({ ...base, background_tasks: [] }, { ids: {} })).toBe('Stop:completed');
    expect(realFs.existsSync(tmpPath)).toBe(false);
    expect(realFs.readFileSync(statusPath, 'utf8')).toBe('Stop:completed');
  });

  it('completes on a malformed payload rather than hanging', () => {
    const statusPath = path.join(dir, `${SID}.status`);
    realFs.rmSync(statusPath, { force: true });
    realFs.rmSync(path.join(dir, `${SID}.subagents`), { force: true });
    const res = spawnSync(py.cmd, [...py.args, script, 'CLAUDE_IDE_SESSION_ID', dir], {
      input: 'not json at all',
      env: { ...process.env, CLAUDE_IDE_SESSION_ID: SID },
      encoding: 'utf8',
    });
    expect(res.status).toBe(0);
    expect(realFs.readFileSync(statusPath, 'utf8')).toBe('Stop:completed');
  });
});
