import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import Database from 'better-sqlite3';

// No keyring on this machine: secret-tool is missing.
vi.mock('../platform', () => ({ isWin: false, isMac: false, isLinux: true }));
vi.mock('child_process', () => ({ execFileSync: vi.fn(() => { throw new Error('spawn secret-tool ENOENT'); }) }));

import { readCookies } from './cookies';

// Same skip as cookies.test.ts: an Electron-ABI binding does not load under plain Node.
const sqliteUsable = (() => {
  try {
    new Database(':memory:').close();
    return true;
  } catch {
    return false;
  }
})();

function encrypt(prefix: 'v10' | 'v11', text: string): Buffer {
  const key = crypto.pbkdf2Sync('peanuts', 'saltysalt', 1, 16, 'sha1');
  const cipher = crypto.createCipheriv('aes-128-cbc', key, Buffer.alloc(16, ' '));
  return Buffer.concat([Buffer.from(prefix), cipher.update(text, 'utf8'), cipher.final()]);
}

describe.runIf(sqliteUsable)('readCookies on Linux without a keyring', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'finevibe-cookies-linux-')); });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  function read(value: Buffer) {
    const file = path.join(dir, 'Cookies');
    const db = new Database(file);
    db.exec('CREATE TABLE cookies(host_key TEXT, name TEXT, encrypted_value BLOB, value TEXT, path TEXT, expires_utc INTEGER, is_secure INTEGER, is_httponly INTEGER, samesite INTEGER)');
    db.prepare('INSERT INTO cookies VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)').run('.example.com', 'sid', value, '', '/', 0, 1, 0, 1);
    db.close();
    return readCookies(file);
  }

  it('imports a v10 cookie without a warning', () => {
    const result = read(encrypt('v10', 'token'));
    expect(result.records.map((r) => r.value)).toEqual(['token']);
    expect(result.keyError).toBeNull();
  });

  it('keeps a v11 cookie the fallback password opened, next to the keyring warning', () => {
    const result = read(encrypt('v11', 'token'));
    expect(result.records.map((r) => r.value)).toEqual(['token']);
    expect(result.keyError).toMatch(/keyring/i);
  });
});
