import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as path from 'path';

const platform = vi.hoisted(() => ({ isWin: false }));
vi.mock('./platform', () => ({ get isWin() { return platform.isWin; }, pythonBin: 'python3' }));
vi.mock('os', () => ({ tmpdir: () => '/tmp', homedir: () => '/home/test' }));
const disk = vi.hoisted(() => ({ mkdirSync: vi.fn(), lstatSync: vi.fn(), chmodSync: vi.fn() }));
vi.mock('fs', () => disk);
vi.mock('electron', () => ({ BrowserWindow: {} }));

import { claimPrivateDir } from './fs-utils';
import { getStatusDir } from './hook-status';

const stat = (uid: number, mode = 0o40700, isDirectory = true) => ({ uid, mode, isDirectory: () => isDirectory });
const UID = 1000;

beforeEach(() => {
  vi.clearAllMocks();
  platform.isWin = false;
  Object.defineProperty(process, 'getuid', { value: () => UID, configurable: true });
});

describe('claimPrivateDir', () => {
  it('accepts our own folder and closes it to others', () => {
    disk.lstatSync.mockReturnValue(stat(UID));
    expect(claimPrivateDir('/tmp/x')).toBe(true);
    expect(disk.chmodSync).not.toHaveBeenCalled();
    disk.lstatSync.mockReturnValue(stat(UID, 0o40777));
    expect(claimPrivateDir('/tmp/x')).toBe(true);
    expect(disk.chmodSync).toHaveBeenCalledWith('/tmp/x', 0o700);
  });

  it("refuses another user's folder, and a link", () => {
    disk.lstatSync.mockReturnValue(stat(UID + 1, 0o40777));
    expect(claimPrivateDir('/tmp/x')).toBe(false);
    disk.lstatSync.mockReturnValue(stat(UID, 0o120777, false));
    expect(claimPrivateDir('/tmp/x')).toBe(false);
    expect(disk.chmodSync).not.toHaveBeenCalled();
  });
});

describe('getStatusDir', () => {
  it('uses the home folder when another user holds the temp name', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    disk.lstatSync.mockReturnValue(stat(UID));
    expect(getStatusDir()).toBe(path.join('/tmp', `finevibe-${UID}`));
    disk.lstatSync.mockReturnValue(stat(UID + 1));
    expect(getStatusDir()).toBe(path.join('/home/test', '.finevibe', 'status'));
    warn.mockRestore();
  });
});
