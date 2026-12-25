import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { readCommandsFromDir } from './provider-config-utils';

/** Real temp root (the repo's test tmp idiom), no fs mocking. */
let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'finevibe-config-utils-'));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('readCommandsFromDir', () => {
  it('uses frontmatter name + description and the filePath under the dir', () => {
    fs.mkdirSync(path.join(dir, 'prompts'));
    fs.writeFileSync(path.join(dir, 'prompts', 'deploy.md'), '---\nname: Deploy\ndescription: Ship it\n---\nbody');
    fs.writeFileSync(path.join(dir, 'prompts', 'notes.txt'), 'ignored');

    expect(readCommandsFromDir(path.join(dir, 'prompts'), 'user')).toEqual([
      {
        name: 'Deploy',
        description: 'Ship it',
        scope: 'user',
        filePath: path.join(dir, 'prompts', 'deploy.md'),
      },
    ]);
  });

  it('falls back to the basename minus .md and an empty description', () => {
    fs.mkdirSync(path.join(dir, 'prompts'));
    fs.writeFileSync(path.join(dir, 'prompts', 'review.md'), '# no frontmatter');

    expect(readCommandsFromDir(path.join(dir, 'prompts'), 'project')).toEqual([
      {
        name: 'review',
        description: '',
        scope: 'project',
        filePath: path.join(dir, 'prompts', 'review.md'),
      },
    ]);
  });

  it('returns [] for a missing directory', () => {
    expect(readCommandsFromDir(path.join(dir, 'absent'), 'user')).toEqual([]);
  });
});
