import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as ts from 'typescript';

// userData under the test's own temp dir - never the electron stub's fixed path.
const userData = vi.hoisted(() => ({ path: '' }));
vi.mock('electron', () => ({ app: { getPath: () => userData.path } }));
import {
  SESSION_REPORT_ENV,
  SESSION_REPORT_EXTENSION_SOURCE,
  SESSION_REPORT_FILENAME,
  ensureSessionReportExtension,
  readLatestSessionReport,
  sessionReportPath,
  _resetSessionReportExtensionForTesting,
} from './session-report-extension';

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fv-session-report-'));
  userData.path = dir;
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  delete process.env[SESSION_REPORT_ENV];
});

/**
 * Run the generated extension against a fake CLI extension API: transpile
 * the TypeScript source the CLI would load, register its handlers, and fire
 * the events the way pi (session_start + reason) and omp (session_start,
 * then session_switch) do.
 */
function loadExtension(): Map<string, (e: unknown, ctx: unknown) => unknown> {
  const js = ts.transpileModule(SESSION_REPORT_EXTENSION_SOURCE, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const mod: { exports: { default?: (pi: unknown) => void } } = { exports: {} };
  new Function('module', 'exports', 'require', js)(mod, mod.exports, require);
  const handlers = new Map<string, (e: unknown, ctx: unknown) => unknown>();
  mod.exports.default!({ on: (name: string, fn: (e: unknown, ctx: unknown) => unknown) => handlers.set(name, fn) });
  return handlers;
}

const ctx = (file: string | undefined, id: string) => ({
  sessionManager: { getSessionFile: () => file, getSessionId: () => id },
});

describe('generated extension', () => {
  it('appends one line per session_start / session_switch with the CLI file and id', () => {
    const report = path.join(dir, 'nested', SESSION_REPORT_FILENAME);
    process.env[SESSION_REPORT_ENV] = report;
    const handlers = loadExtension();
    const a = path.join(dir, 'a.jsonl');
    const b = path.join(dir, 'b.jsonl');
    handlers.get('session_start')!({ type: 'session_start', reason: 'startup' }, ctx(a, 'id-a'));
    handlers.get('session_switch')!({ type: 'session_switch', reason: 'new', previousSessionFile: a }, ctx(b, 'id-b'));
    const lines = fs.readFileSync(report, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(lines).toEqual([
      { v: 1, event: 'session_start', reason: 'startup', file: a, id: 'id-a' },
      { v: 1, event: 'session_switch', reason: 'new', file: b, id: 'id-b' },
    ]);
    expect(readLatestSessionReport(report)).toEqual({ event: 'session_switch', reason: 'new', file: b, id: 'id-b' });
  });

  it('registers nothing when the env var is unset (a terminal run loading it by hand)', () => {
    expect(loadExtension().size).toBe(0);
  });

  it('never throws into the CLI when the report cannot be written', () => {
    const blocker = path.join(dir, 'file');
    fs.writeFileSync(blocker, '');
    process.env[SESSION_REPORT_ENV] = path.join(blocker, 'below-a-file', SESSION_REPORT_FILENAME);
    const handlers = loadExtension();
    expect(() => handlers.get('session_start')!({}, ctx(undefined, 'x'))).not.toThrow();
  });
});

describe('ensureSessionReportExtension()', () => {
  it('writes the source once under userData and rewrites a stale copy', () => {
    _resetSessionReportExtensionForTesting();
    const file = ensureSessionReportExtension();
    expect(fs.readFileSync(file, 'utf8')).toBe(SESSION_REPORT_EXTENSION_SOURCE);
    fs.writeFileSync(file, '// stale');
    _resetSessionReportExtensionForTesting();
    expect(ensureSessionReportExtension()).toBe(file);
    expect(fs.readFileSync(file, 'utf8')).toBe(SESSION_REPORT_EXTENSION_SOURCE);
  });
});

describe('readLatestSessionReport()', () => {
  it('returns null for a missing or empty report', () => {
    expect(readLatestSessionReport(path.join(dir, 'missing.ndjson'))).toBeNull();
    fs.writeFileSync(path.join(dir, 'empty.ndjson'), '');
    expect(readLatestSessionReport(path.join(dir, 'empty.ndjson'))).toBeNull();
  });

  it('is not a transcript: the report file name never matches *.jsonl scans', () => {
    expect(sessionReportPath(dir).endsWith('.jsonl')).toBe(false);
  });

  it('rejects ids that are not bare tokens', () => {
    const report = path.join(dir, SESSION_REPORT_FILENAME);
    fs.writeFileSync(report, `${JSON.stringify({ id: '../x', file: null })}\n`);
    expect(readLatestSessionReport(report)).toBeNull();
  });
});
