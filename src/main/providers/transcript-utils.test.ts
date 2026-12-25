// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { claudeProjectSlug } from './transcript-utils.js';

/**
 * claudeProjectSlug decides the folder name Claude Code stores a project's
 * transcripts under: the cwd with every non-alphanumeric char replaced by '-'.
 * The Windows drive letter is the load-bearing case (OPEN-6 item 4): a wrong
 * slug (e.g. dropping the ':' rule or the drive letter) points the scanner at
 * a folder that does not exist, so every Claude project on that drive is
 * silently skipped.
 */
describe('claudeProjectSlug (Windows drive letter)', () => {
  it('slugs a Windows drive path the way Claude Code names its project dirs', () => {
    // Claude Code's rule for `C:\Users\jane\My-Code\Projects\finevibe`:
    // every non-alphanumeric byte becomes '-', the drive colon included.
    expect(claudeProjectSlug('C:\\Users\\jane\\My-Code\\Projects\\finevibe'))
      .toBe('C--Users-jane-My-Code-Projects-finevibe');
  });

  it('replaces every non-alphanumeric char, including separators and spaces', () => {
    expect(claudeProjectSlug('/home/my own project/v2.0')).toBe('-home-my-own-project-v2-0');
  });

  it('keeps the drive letter and dashes every separator (colon included)', () => {
    // `C:` -> `C-` + the separator dash: two dashes after the drive letter.
    expect(claudeProjectSlug('C:\\dev\\proj1')).toBe('C--dev-proj1');
  });

  it('is deterministic: the same path always yields the same slug', () => {
    const p = 'D:\\Work\\repo (copy)';
    expect(claudeProjectSlug(p)).toBe(claudeProjectSlug(p));
    expect(claudeProjectSlug(p)).not.toBe(claudeProjectSlug('D:\\Work\\repo-copy'));
  });
});