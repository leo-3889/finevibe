import { describe, expect, it } from 'vitest';
import { pythonCommand } from './python';

describe('pythonCommand', () => {
  it('quotes a POSIX path only when the shell would split it', () => {
    expect(pythonCommand('/usr/bin/python3', false)).toBe('/usr/bin/python3');
    expect(pythonCommand("/Users/my own/it's/python3", false)).toBe("'/Users/my own/it'\\''s/python3'");
  });

  it('leaves the Windows command and its arguments alone', () => {
    expect(pythonCommand('py -3', true)).toBe('py -3 -X utf8');
  });
});
