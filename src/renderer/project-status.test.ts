import { describe, it, expect, beforeEach } from 'vitest';
import { getProjectStatus, projectInitial } from './project-status.js';
import {
  initSession,
  setHookStatus,
  _resetForTesting,
} from './session-activity.js';

const project = (...ids: string[]) => ({ sessions: ids.map((id) => ({ id })) });

describe('getProjectStatus', () => {
  beforeEach(() => _resetForTesting());

  it('returns stopped for a project with no sessions', () => {
    expect(getProjectStatus({ sessions: [] })).toBe('stopped');
  });

  it('reflects a single session status', () => {
    initSession('s1');
    expect(getProjectStatus(project('s1'))).toBe('ready');
    setHookStatus('s1', 'working');
    expect(getProjectStatus(project('s1'))).toBe('working');
  });

  it('treats unknown/untracked sessions as stopped', () => {
    // No entry means "never started in this run".
    expect(getProjectStatus(project('ghost'))).toBe('stopped');
  });

  it('a fresh or restored tab beside a working one does not claim the project dot (OPEN-49)', () => {
    initSession('fresh');
    setHookStatus('fresh', 'ready', 'SessionStart');
    initSession('busy');
    setHookStatus('busy', 'working', 'UserPromptSubmit');
    expect(getProjectStatus(project('fresh', 'busy'))).toBe('working');
  });

  it('ranks ready above stopped', () => {
    initSession('ready');
    expect(getProjectStatus(project('ready', 'never-started'))).toBe('ready');
    expect(getProjectStatus(project('never-started'))).toBe('stopped');
  });

  it('prioritises input > waiting > working > completed > ready > stopped', () => {
    initSession('input');
    setHookStatus('input', 'input');
    initSession('working');
    setHookStatus('working', 'working');
    initSession('waiting');
    setHookStatus('waiting', 'waiting', 'StopFailure');
    initSession('completed');
    setHookStatus('completed', 'completed');
    initSession('ready');

    // All present → highest priority wins.
    expect(getProjectStatus(project('ready', 'completed', 'waiting', 'working', 'input'))).toBe('input');
    // Drop input -> waiting wins: blocked-on-you outranks a turn still running.
    expect(getProjectStatus(project('ready', 'completed', 'waiting', 'working'))).toBe('waiting');
    // Drop waiting -> working wins.
    expect(getProjectStatus(project('ready', 'completed', 'working'))).toBe('working');
    // Drop waiting → completed wins.
    expect(getProjectStatus(project('ready', 'completed'))).toBe('completed');
    // Only ready remains.
    expect(getProjectStatus(project('ready'))).toBe('ready');
  });
});

describe('projectInitial', () => {
  it('returns the uppercased first character', () => {
    expect(projectInitial('finevibe')).toBe('F');
    expect(projectInitial('  forty-api')).toBe('F');
  });

  it('handles emoji/multibyte first characters', () => {
    expect(projectInitial('🚀 launcher')).toBe('🚀');
  });

  it('falls back to ? for an empty name', () => {
    expect(projectInitial('   ')).toBe('?');
    expect(projectInitial('')).toBe('?');
  });
});
