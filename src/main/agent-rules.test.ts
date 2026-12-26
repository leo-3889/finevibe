import { readFileSync } from 'fs';
import { join } from 'path';
import { describe, expect, it } from 'vitest';

const root = join(__dirname, '..', '..');
const read = (file: string): string => readFileSync(join(root, file), 'utf-8').replace(/\r\n/g, '\n');

// Pi loads only the first of AGENTS.md / CLAUDE.md it finds, Codex reads AGENTS.md, Claude Code
// CLAUDE.md, Gemini CLI GEMINI.md: rules written anywhere but AGENTS.md reach only some of them.
describe('agent rules', () => {
  it.each(['CLAUDE.md', 'GEMINI.md'])('%s only imports AGENTS.md', (file) => {
    const text = read(file).replace(/<!--[\s\S]*?-->/g, '').trim();
    expect(text).toBe('@AGENTS.md');
  });

  it('AGENTS.md stays below the 32 KiB Codex reads', () => {
    expect(Buffer.byteLength(read('AGENTS.md'))).toBeLessThan(32 * 1024);
  });

  it('AGENTS.md links and skill paths exist', () => {
    const text = read('AGENTS.md');
    const links = [...text.matchAll(/\]\((?!https?:)([^)#]+)/g)].map((m) => m[1]);
    const skills = [...text.matchAll(/`(\.claude\/(?:skills|commands)\/[^`<*]+\.md)`/g)].map((m) => m[1]);
    expect(skills.length).toBeGreaterThan(6);
    for (const file of [...links, ...skills]) expect(() => read(file), file).not.toThrow();
  });

  it('the README mentions the original project on one line only', () => {
    const lines = read('README.md').split('\n').filter((line) => /vibeyard|fork|upstream/i.test(line));
    expect(lines).toHaveLength(1);
  });
});
