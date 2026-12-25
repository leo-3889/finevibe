import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';
import { execFileSync } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as vm from 'vm';
import { PassThrough, Writable } from 'stream';
import JSZip from 'jszip';

const launcherSource = fs.readFileSync(path.join(process.cwd(), 'bin', 'finevibe.js'), 'utf8');
const launcherVersion = JSON.parse(
  fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8'),
).version as string;

// P1-7 (fork identity): releases come only from the fork repo named by
// FINEVIBE_RELEASE_REPO — there is no built-in default.
const forkEnv = { FINEVIBE_RELEASE_REPO: 'leo-3889/vibeyard' };

type FakeResponse = PassThrough & { statusCode: number; headers: Record<string, string> };

// C4S-11: followRedirects arms req.setTimeout(30 s) — fakes carry the handle.
function fakeRequest() {
  return { on: vi.fn(), setTimeout: vi.fn() };
}

function fakeResponse(opts: { statusCode?: number; headers?: Record<string, string> } = {}): FakeResponse {
  const res = new PassThrough() as FakeResponse;
  res.statusCode = opts.statusCode ?? 200;
  res.headers = opts.headers ?? {};
  return res;
}

function rejectsWith(promise: Promise<unknown>): Promise<string> {
  return promise.then(
    () => {
      throw new Error('expected rejection, got fulfillment');
    },
    (err: { message?: string }) => String(err?.message ?? err),
  );
}

interface LoadOptions {
  env?: Record<string, string>;
  httpsGet?: Mock;
  installedVersion?: string | null;
  // Replace the fake fs wholesale — desktop-integration tests exercise
  // real readdirSync/copyFileSync against a temp-dir fixture.
  fs?: Record<string, unknown>;
  // Replace the unzip/PowerShell call, for tests that extract onto a real disk.
  execFileSync?: Mock;
  platform?: string;
  arch?: string;
  argv?: string[];
  // Home dir the launcher builds APP_DIR from; override to carry path
  // characters the extractor must not re-parse ($, quotes, [ ]).
  homedir?: string;
}

const PID = 4242;

function loadLauncher(options: LoadOptions = {}) {
  const httpsGet = options.httpsGet ?? vi.fn();
  const spawn = vi.fn((_command: string, ..._callArgs: unknown[]) => ({ unref: vi.fn(), on: vi.fn() }));
  const execFileSync = options.execFileSync ?? vi.fn();
  const homedir = options.homedir ?? '/home/test';
  const fakeFs = {
    readFileSync: vi.fn(() => {
      if (options.installedVersion === null) throw new Error('missing');
      return JSON.stringify({ version: options.installedVersion ?? launcherVersion });
    }),
    existsSync: vi.fn(() => true),
    mkdirSync: vi.fn(),
    rmSync: vi.fn(),
    renameSync: vi.fn(),
    chmodSync: vi.fn(),
    unlinkSync: vi.fn(),
    writeFileSync: vi.fn(),
    createWriteStream: vi.fn(() => new Writable({ write(_chunk, _enc, cb) { cb(); } })),
    createReadStream: vi.fn(() => new PassThrough()),
  };
  const consoleLog = vi.fn();
  const consoleError = vi.fn();
  const context: Record<string, unknown> = {
    require: (name: string) => {
      if (name === 'https') return { get: httpsGet };
      if (name === 'http') throw new Error('launcher must never require http');
      if (name === 'fs') return options.fs ?? fakeFs;
      if (name === 'crypto') return crypto;
      if (name === 'os') return { homedir: () => homedir };
      if (name === 'path') return path;
      if (name === 'child_process') return { spawn, execSync: vi.fn(), execFileSync };
      if (name === '../package.json') return { version: launcherVersion };
      return {};
    },
    process: {
      platform: options.platform ?? 'linux', arch: options.arch ?? 'x64',
      argv: options.argv ?? ['node', 'finevibe'],
      pid: PID,
      env: options.env ?? {}, exit: vi.fn(), stdout: { write: vi.fn() },
    },
    console: { log: consoleLog, error: consoleError },
    module: { exports: {} },
    // URL and Buffer are Node globals, not vm-context intrinsics; the real CLI always has both.
    URL,
    Buffer,
  };
  vm.runInNewContext(launcherSource, context);
  const exports = (context.module as { exports: Record<string, any> }).exports;
  return { exports, httpsGet, fakeFs, consoleLog, consoleError, spawn, execFileSync, homedir };
}

function servingRelease(assets: Array<{ name: string; digest?: string }>) {
  return vi.fn((_url: string, _opts: unknown, cb: (res: FakeResponse) => void) => {
    const res = fakeResponse();
    cb(res);
    queueMicrotask(() => res.end(JSON.stringify({ assets })));
    return fakeRequest();
  });
}

function readingFile(content: Buffer) {
  return vi.fn(() => {
    const s = new PassThrough();
    s.end(content);
    return s;
  });
}

// The launcher auto-runs main() at load; its install chain (download → extract
// → launch) is async with no exported handle, so tests wait on the observable
// end state and surface the launcher's own error output on timeout.
async function until(ready: () => boolean, diagnose: () => string = () => 'no observable result'): Promise<void> {
  for (let tick = 0; tick < 1000; tick++) {
    if (ready()) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error(`launcher never reached the expected state: ${diagnose()}`);
}

describe('Linux npm launcher', () => {
  it('starts an installed AppImage and passes app arguments', async () => {
    const source = fs.readFileSync(path.join(process.cwd(), 'bin', 'finevibe.js'), 'utf8');
    const version = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8')).version as string;
    const spawn = vi.fn(() => ({ unref: vi.fn(), on: vi.fn() }));
    const fakeFs = {
      readFileSync: vi.fn(() => JSON.stringify({ version })),
      existsSync: vi.fn(() => true),
    };
    const fakeProcess = {
      platform: 'linux', arch: 'x64', argv: ['node', 'finevibe', '--example'],
      env: {}, exit: vi.fn(), stdout: { write: vi.fn() },
    };
    const context = {
      require: (name: string) => {
        if (name === 'fs') return fakeFs;
        if (name === 'os') return { homedir: () => '/home/test' };
        if (name === 'path') return path;
        if (name === 'child_process') return { spawn, execSync: vi.fn() };
        if (name === '../package.json') return { version };
        return {};
      },
      process: fakeProcess,
      console: { log: vi.fn(), error: vi.fn() },
    };
    await vm.runInNewContext(source, context);
    // DEFECT 53: extract-and-run is the default on EVERY linux host, so the
    // env rides the spawn even on a box where /dev/fuse exists (fakeFs
    // existsSync is unconditional `true` above).
    expect(spawn).toHaveBeenCalledWith(
      path.join('/home/test', '.finevibe', 'app', 'FineVibe.AppImage'),
      ['--example'],
      { detached: true, stdio: 'ignore', env: { APPIMAGE_EXTRACT_AND_RUN: '1' } },
    );
    expect(fakeProcess.exit).not.toHaveBeenCalled();
  });

  // DEFECT 53: /dev/fuse is NOT a mount-capability probe. fuse3 creates it on
  // Ubuntu 24.04+, where the AppImage runtime (it dlopens the removed
  // libfuse2) fails to MOUNT — a bare spawn there produced a dead mount and no
  // window. So the launcher always sets APPIMAGE_EXTRACT_AND_RUN=1, and the
  // only route back to the FUSE mount path is the explicit
  // FINEVIBE_APPIMAGE_MOUNT=1 opt-in, which still requires /dev/fuse.
  async function linuxSpawnOptions(opts: { env?: Record<string, string>; fusePresent?: boolean } = {}) {
    const version = JSON.parse(
      fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8'),
    ).version as string;
    const spawn = vi.fn(
      (_command: string, _args: string[], _options: Record<string, unknown>) => ({ unref: vi.fn(), on: vi.fn() }),
    );
    const fakeFs = {
      readFileSync: vi.fn(() => JSON.stringify({ version })),
      existsSync: vi.fn((p: string) => (opts.fusePresent === false ? p !== '/dev/fuse' : true)),
    };
    const context = {
      require: (name: string) => {
        if (name === 'fs') return fakeFs;
        if (name === 'os') return { homedir: () => '/home/test' };
        if (name === 'path') return path;
        if (name === 'child_process') return { spawn, execSync: vi.fn() };
        if (name === '../package.json') return { version };
        return {};
      },
      process: {
        platform: 'linux', arch: 'x64', argv: ['node', 'finevibe', '--example'],
        env: opts.env ?? {}, exit: vi.fn(), stdout: { write: vi.fn() },
      },
      console: { log: vi.fn(), error: vi.fn() },
    };
    await vm.runInNewContext(launcherSource, context);
    return spawn.mock.calls[0][2];
  }

  it('extracts and runs even when /dev/fuse exists (fuse3 + no libfuse2)', async () => {
    expect(await linuxSpawnOptions({ fusePresent: true })).toEqual({
      detached: true,
      stdio: 'ignore',
      env: { APPIMAGE_EXTRACT_AND_RUN: '1' },
    });
  });

  it('takes the FUSE mount path only on the FINEVIBE_APPIMAGE_MOUNT opt-in', async () => {
    expect(await linuxSpawnOptions({ env: { FINEVIBE_APPIMAGE_MOUNT: '1' }, fusePresent: true })).toEqual({
      detached: true,
      stdio: 'ignore',
    });
    // The opt-in does not override a host that genuinely has no /dev/fuse.
    expect(await linuxSpawnOptions({ env: { FINEVIBE_APPIMAGE_MOUNT: '1' }, fusePresent: false })).toEqual({
      detached: true,
      stdio: 'ignore',
      env: { FINEVIBE_APPIMAGE_MOUNT: '1', APPIMAGE_EXTRACT_AND_RUN: '1' },
    });
  });
});

describe('launcher release repo', () => {
  // P2-77/P1-7 retarget (plan §1(iv), FORK identity): the previously pinned
  // "defaults to the upstream repo" behavior is the bug — a fork launcher
  // must never download from the upstream feed. Unset/malformed = no feed,
  // and a fresh install then refuses to download.
  it('has no release feed when FINEVIBE_RELEASE_REPO is unset', () => {
    const { exports } = loadLauncher();
    expect(exports.REPO).toBeNull();
    expect(exports.RELEASES_URL).toBeNull();
    expect(exports.RELEASE_API_URL).toBeNull();
  });

  it('has no release feed for a malformed FINEVIBE_RELEASE_REPO', () => {
    const { exports } = loadLauncher({ env: { FINEVIBE_RELEASE_REPO: 'not-a-slug' } });
    expect(exports.REPO).toBeNull();
    expect(exports.RELEASES_URL).toBeNull();
  });

  it('FINEVIBE_RELEASE_REPO points downloads and the API at the fork repo', () => {
    const { exports } = loadLauncher({ env: forkEnv });
    expect(exports.REPO).toBe('leo-3889/vibeyard');
    expect(exports.RELEASES_URL).toBe('https://github.com/leo-3889/vibeyard/releases');
    expect(exports.RELEASE_API_URL).toBe(
      `https://api.github.com/repos/leo-3889/vibeyard/releases/tags/v${launcherVersion}`,
    );
  });

  it('refuses the download on a fresh install with no feed configured', async () => {
    const httpsGet = vi.fn();
    const { consoleError, spawn } = loadLauncher({ env: {}, installedVersion: null, httpsGet });
    await until(
      () => consoleError.mock.calls.length > 0,
      () => 'launcher neither reported an error nor launched',
    );
    const message = consoleError.mock.calls.map((call) => String(call[0])).join('\n');
    expect(message).toMatch(/FINEVIBE_RELEASE_REPO/);
    expect(httpsGet).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
  });
});

describe('launcher followRedirects', () => {
  it('follows https redirects, including relative locations', async () => {
    const finalRes = fakeResponse();
    const httpsGet = vi.fn((url: string, _opts: unknown, cb: (res: FakeResponse) => void) => {
      if (url === 'https://github.com/o/r/releases/download/v1/asset.zip') {
        cb(fakeResponse({ statusCode: 302, headers: { location: '/redirected/asset.zip' } }));
      } else if (url === 'https://github.com/redirected/asset.zip') {
        cb(fakeResponse({ statusCode: 302, headers: { location: 'https://objects.example.com/asset.zip' } }));
      } else {
        cb(finalRes);
      }
      return fakeRequest();
    });
    const { exports } = loadLauncher({ httpsGet });
    const res = await exports.followRedirects('https://github.com/o/r/releases/download/v1/asset.zip');
    expect(res).toBe(finalRes);
    expect(httpsGet.mock.calls.map((c) => c[0])).toEqual([
      'https://github.com/o/r/releases/download/v1/asset.zip',
      'https://github.com/redirected/asset.zip',
      'https://objects.example.com/asset.zip',
    ]);
  });

  it('rejects a redirect that downgrades to http', async () => {
    const httpsGet = vi.fn((_url: string, _opts: unknown, cb: (res: FakeResponse) => void) => {
      cb(fakeResponse({ statusCode: 302, headers: { location: 'http://evil.example/asset.zip' } }));
      return fakeRequest();
    });
    const { exports } = loadLauncher({ httpsGet });
    const message = await rejectsWith(
      exports.followRedirects('https://github.com/o/r/releases/download/v1/asset.zip'),
    );
    expect(message).toMatch(/non-HTTPS/i);
    expect(httpsGet).toHaveBeenCalledTimes(1);
  });

  it('rejects a non-https initial URL without any request', async () => {
    const { exports, httpsGet } = loadLauncher();
    const message = await rejectsWith(exports.followRedirects('http://example.com/asset.zip'));
    expect(message).toMatch(/non-HTTPS/i);
    expect(httpsGet).not.toHaveBeenCalled();
  });
});

describe('launcher getJson', () => {
  it('sends the GitHub API Accept header and the finevibe user agent', async () => {
    const httpsGet = vi.fn((_url: string, _opts: unknown, cb: (res: FakeResponse) => void) => {
      const res = fakeResponse();
      cb(res);
      queueMicrotask(() => res.end(JSON.stringify({ assets: [] })));
      return fakeRequest();
    });
    const { exports } = loadLauncher({ env: forkEnv, httpsGet });
    const body = await exports.getJson(exports.RELEASE_API_URL);
    expect(body).toEqual({ assets: [] });
    expect(httpsGet.mock.calls[0][1]).toMatchObject({
      headers: { 'User-Agent': 'finevibe-cli', Accept: 'application/vnd.github+json' },
    });
  });
});

describe('launcher digest verification', () => {
  const asset = `FineVibe-${launcherVersion}-linux-x64.AppImage`;
  const content = Buffer.from('finevibe-appimage-payload');
  const contentHex = crypto.createHash('sha256').update(content).digest('hex');

  it('passes when the published sha256 digest matches', async () => {
    const { exports, fakeFs } = loadLauncher({
      env: forkEnv,
      httpsGet: servingRelease([{ name: asset, digest: `sha256:${contentHex}` }]),
    });
    fakeFs.createReadStream.mockImplementation(readingFile(content));
    await expect(exports.verifyAssetDigest('/tmp/asset.tmp', asset)).resolves.toBe('ok');
  });

  it('fails when the digest does not match', async () => {
    const { exports, fakeFs, consoleError } = loadLauncher({
      env: forkEnv,
      httpsGet: servingRelease([{ name: asset, digest: `sha256:${'f'.repeat(64)}` }]),
    });
    fakeFs.createReadStream.mockImplementation(readingFile(content));
    await expect(exports.verifyAssetDigest('/tmp/asset.tmp', asset)).resolves.toBe('mismatch');
    expect(consoleError).toHaveBeenCalledWith(expect.stringContaining('Checksum mismatch'));
  });

  // P2-2: a missing digest is 'unavailable', NOT a silent pass. download()
  // turns every non-'ok' into refuse-and-redownload.
  it('reports unavailable when the asset has no published digest', async () => {
    const { exports, fakeFs, consoleLog } = loadLauncher({
      env: forkEnv,
      httpsGet: servingRelease([{ name: asset }]),
    });
    fakeFs.createReadStream.mockImplementation(readingFile(content));
    await expect(exports.verifyAssetDigest('/tmp/asset.tmp', asset)).resolves.toBe('unavailable');
    expect(consoleLog).toHaveBeenCalledWith(expect.stringContaining('cannot be verified'));
  });

  it('reports unavailable when the asset is missing from the release', async () => {
    const { exports, consoleLog } = loadLauncher({
      env: forkEnv,
      httpsGet: servingRelease([{ name: 'Other-asset.zip', digest: `sha256:${contentHex}` }]),
    });
    await expect(exports.verifyAssetDigest('/tmp/asset.tmp', asset)).resolves.toBe('unavailable');
    expect(consoleLog).toHaveBeenCalledWith(expect.stringContaining('not found in release metadata'));
  });

  it('reports unavailable when the API returns an error status', async () => {
    const { exports, consoleLog } = loadLauncher({
      env: forkEnv,
      httpsGet: vi.fn((_url: string, _opts: unknown, cb: (res: FakeResponse) => void) => {
        const res = fakeResponse({ statusCode: 403 });
        cb(res);
        queueMicrotask(() => res.end('rate limited'));
        return fakeRequest();
      }),
    });
    await expect(exports.verifyAssetDigest('/tmp/asset.tmp', asset)).resolves.toBe('unavailable');
    expect(consoleLog).toHaveBeenCalledWith(expect.stringContaining('Could not fetch release metadata'));
  });

  it('reports unavailable when the API request errors', async () => {
    const { exports, consoleLog } = loadLauncher({
      env: forkEnv,
      httpsGet: vi.fn((_url: string, _opts: unknown, _cb: unknown) => ({
        on: (event: string, handler: (err: Error) => void) => {
          if (event === 'error') queueMicrotask(() => handler(new Error('ETIMEDOUT')));
        },
        setTimeout: vi.fn(),
      })),
    });
    await expect(exports.verifyAssetDigest('/tmp/asset.tmp', asset)).resolves.toBe('unavailable');
    expect(consoleLog).toHaveBeenCalledWith(expect.stringContaining('ETIMEDOUT'));
  });
});

describe('launcher download', () => {
  const asset = `FineVibe-${launcherVersion}-linux-x64.AppImage`;
  const tmpFile = path.join('/home/test', '.finevibe', 'app', `${asset}.${PID}.tmp`);
  const content = Buffer.from('finevibe-appimage-payload');
  const contentHex = crypto.createHash('sha256').update(content).digest('hex');

  function servingDownloadAndApi(digest: string | undefined) {
    return vi.fn((url: string, _opts: unknown, cb: (res: FakeResponse) => void) => {
      const res = fakeResponse();
      cb(res);
      if (url.includes('api.github.com')) {
        const assets = digest === undefined ? [{ name: asset }] : [{ name: asset, digest }];
        queueMicrotask(() => res.end(JSON.stringify({ assets })));
      } else {
        expect(url).toBe(`https://github.com/leo-3889/vibeyard/releases/download/v${launcherVersion}/${asset}`);
        queueMicrotask(() => res.end(content));
      }
      return fakeRequest();
    });
  }

  it('keeps the file when the digest matches', async () => {
    const { exports, fakeFs } = loadLauncher({ env: forkEnv, httpsGet: servingDownloadAndApi(`sha256:${contentHex}`) });
    fakeFs.createReadStream.mockImplementation(readingFile(content));
    await expect(exports.download(asset)).resolves.toBe(tmpFile);
    // only the pre-download cleanup delete runs
    expect(fakeFs.rmSync).toHaveBeenCalledTimes(1);
  });

  it('redownloads once, then refuses when the digest mismatches', async () => {
    const { exports, fakeFs, httpsGet } = loadLauncher({
      env: forkEnv,
      httpsGet: servingDownloadAndApi(`sha256:${'0'.repeat(64)}`),
    });
    fakeFs.createReadStream.mockImplementation(readingFile(content));
    const message = await rejectsWith(exports.download(asset));
    expect(message).toMatch(/Refusing to install unverified bytes/i);
    expect(message).toMatch(/Checksum mismatch/i);
    expect(fakeFs.rmSync).toHaveBeenLastCalledWith(tmpFile, { force: true });
    // 2 attempts × (pre-download cleanup + post-failure delete)
    expect(fakeFs.rmSync).toHaveBeenCalledTimes(4);
    const downloads = httpsGet.mock.calls
      .map((call) => String(call[0]))
      .filter((url) => !url.includes('api.github.com'));
    expect(downloads).toHaveLength(2);
  });

  // P2-2 regression: an unpublished digest used to fail OPEN — the launcher
  // logged "skipping checksum verification" and installed the bytes.
  it('refuses to install when no digest is published', async () => {
    const { exports, fakeFs, consoleLog, httpsGet } = loadLauncher({
      env: forkEnv,
      httpsGet: servingDownloadAndApi(undefined),
    });
    fakeFs.createReadStream.mockImplementation(readingFile(content));
    const message = await rejectsWith(exports.download(asset));
    expect(message).toMatch(/Refusing to install unverified bytes/i);
    expect(message).toMatch(/No verifiable sha256 digest/i);
    expect(consoleLog).toHaveBeenCalledWith(expect.stringContaining('cannot be verified'));
    expect(fakeFs.rmSync).toHaveBeenLastCalledWith(tmpFile, { force: true });
    const downloads = httpsGet.mock.calls
      .map((call) => String(call[0]))
      .filter((url) => !url.includes('api.github.com'));
    expect(downloads).toHaveLength(2);
  });

  it('installs when the redownload verifies (transient corruption/API)', async () => {
    const good = Buffer.from('finevibe-appimage-payload-good');
    const goodHex = crypto.createHash('sha256').update(good).digest('hex');
    const { exports, fakeFs, httpsGet } = loadLauncher({
      env: forkEnv,
      httpsGet: servingDownloadAndApi(`sha256:${goodHex}`),
    });
    // Attempt 1 hashes corrupt bytes → mismatch → redownload; attempt 2 the
    // verified bytes install.
    let reads = 0;
    fakeFs.createReadStream.mockImplementation(() => readingFile(reads++ === 0 ? content : good)());
    await expect(exports.download(asset)).resolves.toBe(tmpFile);
    const downloads = httpsGet.mock.calls
      .map((call) => String(call[0]))
      .filter((url) => !url.includes('api.github.com'));
    expect(downloads).toHaveLength(2);
  });
});

describe('launcher linux asset name', () => {
  // electron-builder expands ${arch} per target extension (builder-util
  // getArtifactArchName): the AppImage is published as `-linux-x86_64`, the
  // deb as `-linux-amd64`. A launcher asking for either other spelling gets a
  // 404 and every fresh install fails.
  const appImageAsset = `FineVibe-${launcherVersion}-linux-x86_64.AppImage`;
  const appDir = path.join('/home/test', '.finevibe', 'app');
  const appPath = path.join(appDir, 'FineVibe.AppImage');
  const content = Buffer.from('finevibe-appimage-payload');
  const contentHex = crypto.createHash('sha256').update(content).digest('hex');

  function servingX8664Only() {
    const downloadUrl = `https://github.com/leo-3889/vibeyard/releases/download/v${launcherVersion}/${appImageAsset}`;
    const apiUrl = `https://api.github.com/repos/leo-3889/vibeyard/releases/tags/v${launcherVersion}`;
    const httpsGet = vi.fn((url: string, _opts: unknown, cb: (res: FakeResponse) => void) => {
      const known = url === downloadUrl || url === apiUrl;
      const res = fakeResponse(known ? {} : { statusCode: 404 });
      cb(res);
      queueMicrotask(() => {
        if (url === apiUrl) res.end(JSON.stringify({ assets: [{ name: appImageAsset, digest: `sha256:${contentHex}` }] }));
        else if (url === downloadUrl) res.end(content);
        else res.end('Not Found');
      });
      return fakeRequest();
    });
    return { httpsGet, downloadUrl, apiUrl };
  }

  it('asks the release API for the linux-x86_64 asset name on linux/x64', () => {
    const { exports } = loadLauncher();
    expect(exports.getAssetName()).toBe(appImageAsset);
  });

  it('downloads and installs the linux-x86_64 AppImage on a fresh linux install', async () => {
    const { httpsGet, downloadUrl, apiUrl } = servingX8664Only();
    const { exports, fakeFs, consoleError, spawn } = loadLauncher({ env: forkEnv, httpsGet, installedVersion: null });
    fakeFs.createReadStream.mockImplementation(readingFile(content));

    // A stale asset name 404s, so `until` reports the launcher's own error text;
    // the generous timeout keeps that message ahead of vitest's default 5s.
    await until(
      () => spawn.mock.calls.length > 0,
      () => consoleError.mock.calls.map((call) => String(call[0])).join('\n') || 'no launch and no launcher error',
    );

    const requested = httpsGet.mock.calls.map((call) => String(call[0]));
    expect(requested).toContain(downloadUrl);
    expect(requested).toContain(apiUrl);
    expect(requested.filter((url) => url.includes('-linux-x64') || url.includes('-linux-amd64'))).toEqual([]);

    // The downloaded asset becomes the AppImage the launcher runs, always
    // through the self-extraction path (DEFECT 53).
    expect(fakeFs.renameSync).toHaveBeenCalledWith(path.join(appDir, `${appImageAsset}.${PID}.tmp`), appPath);
    expect(fakeFs.chmodSync).toHaveBeenCalledWith(path.join(appDir, `${appImageAsset}.${PID}.tmp`), 0o755);
    expect(fakeFs.writeFileSync).toHaveBeenCalledWith(
      path.join(appDir, 'version.json'),
      JSON.stringify({ version: launcherVersion }),
    );
    expect(spawn).toHaveBeenCalledWith(appPath, [], {
      detached: true,
      stdio: 'ignore',
      env: { ...forkEnv, APPIMAGE_EXTRACT_AND_RUN: '1' },
    });
    expect(consoleError).not.toHaveBeenCalled();
    expect(exports.RELEASE_API_URL).toBe(apiUrl);
  }, 15000);
});

// Row 67: release.yml builds Windows with `--win … --x64` only, so no
// `-win-arm64.zip` asset exists. This file had no win32 case at all — the
// same blind spot that let the linux name bug (row 51) ship green.
describe('launcher windows asset name', () => {
  it('requests the win-x64 zip on win32/x64', () => {
    const { exports } = loadLauncher({ platform: 'win32', arch: 'x64' });
    expect(exports.getAssetName()).toBe(`FineVibe-${launcherVersion}-win-x64.zip`);
    // Derived INDEPENDENTLY from the builder template (as the linux gate above
    // does): launcher and workflow must not be able to drift together to a
    // wrong-but-matching spelling, which is how the linux name bug shipped.
    const winTemplate = JSON.parse(
      fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8'),
    ).build.win.artifactName as string;
    expect(winTemplate.replace('${version}', launcherVersion).replace('${ext}', 'zip').replace('${arch}', 'x64'))
      .toBe(exports.getAssetName());
  });

  it('refuses win32/arm64 early instead of requesting an unpublished asset', async () => {
    const { exports, httpsGet, spawn, consoleError } = loadLauncher({
      env: forkEnv, platform: 'win32', arch: 'arm64',
    });
    expect(() => exports.getAssetName()).toThrow(/arm64/);
    // The guard must also fire in the real main() flow: an actionable message
    // naming the x64-only build, not a downloaded 404 and not a launch.
    await until(
      () => consoleError.mock.calls.length > 0,
      () => 'arm64 win launcher neither reported an error nor launched',
    );
    const message = consoleError.mock.calls.map((call) => String(call[0])).join('\n');
    expect(message).toMatch(/arm64/i);
    expect(message).toMatch(/x64/);
    expect(httpsGet).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
  });
});

// Rows 68 + 106: PowerShell re-tokenizes and re-parses whatever it is handed
// on -Command, so `$`, quotes and `[ ]` in a profile path were expanded or
// split even with no shell in between. The fix moves the paths to environment
// variables and the script to -EncodedCommand, and bounds the spawn.
describe('launcher extraction', () => {
  let home: string;
  let appDir: string;
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'finevibe-launcher-'));
    appDir = path.join(home, '.finevibe', 'app');
    fs.mkdirSync(path.join(appDir, 'resources'), { recursive: true });
    fs.writeFileSync(path.join(appDir, 'FineVibe.exe'), 'old exe');
    fs.writeFileSync(path.join(appDir, 'resources', 'app.asar'), 'old asar');
    fs.writeFileSync(path.join(appDir, 'version.json'), '{"version":"0.0.1"}');
  });
  afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

  const read = (...parts: string[]) => fs.readFileSync(path.join(appDir, ...parts), 'utf8');
  function download(content: string | Buffer = 'zip'): string {
    const zipPath = path.join(appDir, `FineVibe-${launcherVersion}-win-x64.zip.${PID}.tmp`);
    fs.writeFileSync(zipPath, content);
    return zipPath;
  }
  // The launcher starts main() on load; `--version` makes that a no-op here.
  const windows = { platform: 'win32', arch: 'x64', argv: ['node', 'finevibe', '--version'] };
  /** Stands in for PowerShell: writes the archive's files into the folder it is given. */
  const unpacking = (files: Record<string, string>) => vi.fn((_c: string, _a: string[], o: { env: Record<string, string> }) => {
    for (const [name, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(o.env.FV_DIR, name)), { recursive: true });
      fs.writeFileSync(path.join(o.env.FV_DIR, name), content);
    }
  });

  it('passes paths by env and the script by -EncodedCommand, with a timeout', () => {
    const execFileSync = unpacking({ 'FineVibe.exe': 'new exe' });
    const { exports } = loadLauncher({ ...windows, homedir: home, fs, execFileSync });
    const zipPath = download();
    exports.extract(zipPath);

    expect(execFileSync).toHaveBeenCalledTimes(1);
    const [command, args, options] = execFileSync.mock.calls[0] as unknown as
      [string, string[], { env: Record<string, string>; timeout: number }];
    expect(command).toBe('powershell');
    expect(args).toContain('-EncodedCommand');
    expect(args).not.toContain('-Command');
    // -EncodedCommand is base64 of the UTF-16LE script body, which PowerShell
    // decodes verbatim — nothing tokenizes it on the way in.
    const script = Buffer.from(String(args[args.indexOf('-EncodedCommand') + 1]), 'base64').toString('utf16le');
    expect(script).toContain('ExtractToDirectory($env:FV_ZIP, $env:FV_DIR)');
    // No path text reaches the script; the paths arrive through the environment.
    expect(script).not.toContain(home);
    expect(args.join(' ')).not.toContain(home);
    expect(options.env.FV_ZIP).toBe(zipPath);
    expect(path.dirname(options.env.FV_DIR)).toBe(appDir);
    expect(options.timeout).toBeGreaterThan(0);
  });

  it('replaces the app, keeps unrelated files and leaves nothing behind', () => {
    const { exports } = loadLauncher({
      ...windows, homedir: home, fs,
      execFileSync: unpacking({ 'FineVibe.exe': 'new exe', 'resources/app.asar': 'new asar' }),
    });
    exports.extract(download());
    expect(read('FineVibe.exe')).toBe('new exe');
    expect(read('resources', 'app.asar')).toBe('new asar');
    expect(JSON.parse(read('version.json'))).toEqual({ version: launcherVersion });
    expect(fs.readdirSync(appDir).sort()).toEqual(['FineVibe.exe', 'resources', 'version.json']);
  });

  it.each([
    ['unpacking fails', vi.fn(() => { throw new Error('corrupt'); })],
    ['the archive has no app in it', unpacking({ 'readme.txt': 'x' })],
  ])('keeps the installed app when %s', (_name, execFileSync) => {
    const { exports } = loadLauncher({ ...windows, homedir: home, fs, execFileSync });
    expect(() => exports.extract(download())).toThrow();
    expect(read('FineVibe.exe')).toBe('old exe');
    expect(read('resources', 'app.asar')).toBe('old asar');
    expect(fs.readdirSync(appDir).sort()).toEqual(['FineVibe.exe', 'resources', 'version.json']);
  });

  it('puts every file back when one of them cannot be replaced', () => {
    const lockedFs = {
      ...fs,
      renameSync: (from: string, to: string) => {
        if (to === path.join(appDir, 'resources') && from.includes('.new-')) throw new Error('locked');
        fs.renameSync(from, to);
      },
    };
    const { exports } = loadLauncher({
      ...windows, homedir: home, fs: lockedFs,
      execFileSync: unpacking({ 'FineVibe.exe': 'new exe', 'resources/app.asar': 'new asar' }),
    });
    expect(() => exports.extract(download())).toThrow(/Close FineVibe and try again/);
    expect(read('FineVibe.exe')).toBe('old exe');
    expect(read('resources', 'app.asar')).toBe('old asar');
    expect(JSON.parse(read('version.json'))).toEqual({ version: '0.0.1' });
  });

  // Every other case fakes PowerShell, which is how a script it refuses to run
  // (Expand-Archive on a `.tmp` name) once went unnoticed.
  it.runIf(process.platform === 'win32')('unpacks a real archive with the real PowerShell', async () => {
    const zip = new JSZip();
    zip.file('FineVibe.exe', 'new exe').file('resources/app.asar', 'new asar');
    const { exports } = loadLauncher({
      ...windows, homedir: home, fs, env: process.env as Record<string, string>,
      execFileSync: vi.fn(execFileSync as (...args: unknown[]) => unknown),
    });
    exports.extract(download(await zip.generateAsync({ type: 'nodebuffer' })));
    expect(read('FineVibe.exe')).toBe('new exe');
    expect(read('resources', 'app.asar')).toBe('new asar');
  }, 60_000);

  it('removes day-old leftovers before a download, but not another launcher\'s files', async () => {
    const old = new Date(Date.now() - 48 * 60 * 60 * 1000);
    for (const [name, stale] of [['a.zip.1.tmp', true], ['b.zip.2.tmp', false]] as const) {
      fs.writeFileSync(path.join(appDir, name), 'x');
      if (stale) fs.utimesSync(path.join(appDir, name), old, old);
    }
    const httpsGet = vi.fn((_u: string, _o: unknown, cb: (res: FakeResponse) => void) => {
      cb(fakeResponse({ statusCode: 404 }));
      return fakeRequest();
    });
    const { exports } = loadLauncher({ ...windows, homedir: home, fs, env: forkEnv, httpsGet });
    await rejectsWith(exports.download('x.zip'));
    expect(fs.existsSync(path.join(appDir, 'a.zip.1.tmp'))).toBe(false);
    expect(fs.existsSync(path.join(appDir, 'b.zip.2.tmp'))).toBe(true);
  });
});

// Row 81: `open <app> --args` activates the already-running instance (or
// another copy registered under the same bundle id) and drops both the
// arguments and the caller's environment (row 64) — `finevibe <file>`
// silently no-oped the second time. The direct bundle exec matches the
// win/linux branches; the app's single-instance lock handles the restart.
describe('launcher mac launch', () => {
  it('execs Contents/MacOS/FineVibe with the caller arguments instead of open --args', async () => {
    const fileArg = path.join('/tmp', 'My Project', 'note $1.txt');
    const { spawn, consoleError } = loadLauncher({
      platform: 'darwin', arch: 'arm64', argv: ['node', 'finevibe', fileArg, '--flag'],
    });
    await until(
      () => spawn.mock.calls.length > 0,
      () => consoleError.mock.calls.map((call) => String(call[0])).join('\n') || 'mac launcher never spawned',
    );
    expect(spawn).toHaveBeenCalledWith(
      path.join('/home/test', '.finevibe', 'app', 'FineVibe.app', 'Contents', 'MacOS', 'FineVibe'),
      [fileArg, '--flag'],
      { detached: true, stdio: 'ignore' },
    );
    expect(spawn.mock.calls.map((call) => String(call[0]))).not.toContain('open');
    expect(spawn.mock.calls[0][1]).not.toContain('--args');
  });
});

describe('launcher linux deb dependencies', () => {
  // FpmTarget (node_modules/app-builder-lib/out/targets/FpmTarget.js:160-182)
  // REPLACES its defaults with whatever the config sets, so an explicit list has
  // to repeat every builder default. It is explicit because the defaults miss two
  // libraries the binary links: without libasound.so.2 (Debian 12) or libgbm.so.1
  // (Ubuntu 22.04) apt reports success and the app dies at exec. Both ALSA names
  // are listed: Ubuntu 24.04 renamed the package to `libasound2t64`.
  const build = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8')).build;

  it('depends on every builder default plus the ALSA and GBM libraries', () => {
    const source = fs.readFileSync(path.join(process.cwd(), 'node_modules/app-builder-lib/out/targets/FpmTarget.js'), 'utf8');
    const defaults = /getDefaultDepends\(target\) \{[\s\S]*?case "deb":\s*return (\[[^\]]*\])/.exec(source);
    expect(defaults).not.toBeNull();
    const names = JSON.parse(defaults![1]) as string[];
    expect(names).toContain('libnss3');
    expect(build.deb.depends).toEqual(expect.arrayContaining([...names, 'libgbm1', 'libasound2t64 | libasound2']));
    // The Chrome-import keyring lookup is optional.
    expect(build.deb.recommends).toEqual(['libsecret-tools']);
  });

  it('ships its own AppImage start script on the runtime that needs no libfuse2', () => {
    expect(build.linux.extraFiles).toContainEqual({ from: 'scripts/linux/AppRun', to: 'AppRun' });
    expect(build.toolsets.appimage).toBe('1.0.2');
    const script = fs.readFileSync(path.join(process.cwd(), 'scripts/linux/AppRun'), 'utf8');
    expect(script.startsWith('#!')).toBe(true);
    expect(script).not.toContain('\r');
    expect(script).toContain('APPIMAGE_EXIT_AFTER_INSTALL');
    expect(script).toContain('exec "$APPDIR/finevibe"');
  });
});

// Rows 71, 82, 65: build-block settings no runtime test can observe — they
// only exist in the config electron-builder consumes, so they are pinned here
// in the same gate-test style as the deb dependency check above.
describe('packaged build configuration', () => {
  const build = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8')).build;

  it('forces macOS code signing instead of the silent ad-hoc fallback (row 71)', () => {
    // app-builder-lib macPackager.js:215 — `fallBackToAdhoc =
    // (arch === arm64 || arch === universal) && !forceCodeSigning`. Without
    // this flag a missing identity signs every arm64 build with a NEW ad-hoc
    // signature, so consecutive releases carry different signers and macOS
    // treats an update as a different application.
    expect(build.mac.forceCodeSigning).toBe(true);
    // An explicit `identity: null` would now be a hard build error rather
    // than an unsigned artifact that still passes CI.
    expect(build.mac.identity).toBeUndefined();
    // …and the no-secrets `artifacts_only` leg of release.yml builds with
    // exactly that `identity=null`, which app-builder-lib refuses together
    // with forceCodeSigning (macPackager.js:217). If the override disappears,
    // every gate build dies in the mac job.
    const workflow = fs.readFileSync(
      path.join(process.cwd(), '.github', 'workflows', 'release.yml'),
      'utf8',
    );
    expect(workflow).toContain('-c.mac.forceCodeSigning=false');
    expect(workflow).not.toContain('-c.mac.forceCodeSigning=true');
  });

  it('excludes every sourcemap, not only the ones under dist/ (row 82)', () => {
    // `!dist/**/*.map` left the dependency tree's maps in the asar (569 .map
    // files measured in a packaged build).
    expect(build.files).toContain('!**/*.map');
    expect(build.files).not.toContain('!dist/**/*.map');
  });

  it('keeps the FB_BUILD file marker out of every artifact name the launcher fetches', () => {
    // OPEN-16: `4.0.0.<marker>` is a Windows-only on-disk marker, not part of <major>.<minor>.<build> — the NSIS Setup and
    // portable names carry `${env.FB_BUILD}` so a build is identifiable in a folder of
    // installers. It must not reach `build.win` or `build.linux`: `bin/finevibe.js`
    // downloads the win zip (:51), the mac zip (:55-56) and the AppImage (:63) by
    // name, so a segment there 404s every fresh `npx finevibe` install while every CI
    // glob still matches (the mac case is the next test).
    expect(build.nsis.artifactName).toContain('${env.FB_BUILD}');
    expect(build.portable.artifactName).toContain('${env.FB_BUILD}');
    for (const key of ['win', 'linux']) {
      const name = build[key]?.artifactName;
      expect(name, `build.${key}.artifactName must stay defined`).toBeTruthy();
      expect(name).not.toContain('FB_BUILD');
    }
    // An undefined `env.*` macro is a hard abort, not a dropped suffix
    // (app-builder-lib util/macroExpander.js:41-47), so the one workflow step that
    // produces these two targets must export the variable — without it the
    // build-windows job fails instead of shipping an oddly-named artifact.
    const workflow = fs.readFileSync(
      path.join(process.cwd(), '.github', 'workflows', 'release.yml'),
      'utf8',
    );
    expect(workflow).toContain('FB_BUILD: ${{ inputs.build_number || github.run_number }}');
  });

  it('takes `build` as the default bump and hands npm its own word for it', () => {
    // Versions are <major>.<minor>.<build> (docs/release.md, "Version scheme").
    const workflow = fs.readFileSync(path.join(process.cwd(), '.github', 'workflows', 'release.yml'), 'utf8');
    expect(workflow).toMatch(/ {6}version:\r?\n(?: {8}.*\r?\n)*? {8}default: 'build'/);
    expect(workflow).toContain('build) VERSION_INPUT=patch ;;');
  });

  it('leaves the mac artifact names at the builder defaults (row 72)', () => {
    // linux/win set `artifactName`; mac deliberately does not, and the
    // asymmetry is a download contract, not an oversight.
    // ArchiveTarget.js:23-30 — the mac default pattern is
    // `${productName}-${version}[-${arch}]-${os}.${ext}` (the arch part drops
    // for the default arch x64), which is exactly what the npm launcher asks
    // GitHub for: `FineVibe-<v>-mac.zip` / `FineVibe-<v>-arm64-mac.zip`
    // (bin/finevibe.js getAssetName). A `build.mac.artifactName` REPLACES that
    // pattern (platformPackager.js artifactPatternConfig) and renames the zip
    // AND the dmg, so every mac launcher install would 404 on the asset —
    // while `release.yml`'s `out/*.dmg` / `out/*.zip` upload globs stay green
    // and no build step notices. Adding the pattern therefore means editing
    // bin/finevibe.js in the same change.
    expect(build.mac.artifactName).toBeUndefined();
    expect(launcherSource).toContain('FineVibe-${version}-mac.zip');
    expect(launcherSource).toContain('FineVibe-${version}-arm64-mac.zip');
    // The platform tag the other two spellings carry — the reason the mac
    // defaults look inconsistent next to them.
    expect(build.linux.artifactName).toContain('-linux-');
    expect(build.win.artifactName).toContain('-win-');
  });

  it('keeps the AppImage as the only linux feed entry (row 65)', () => {
    // Both linux targets write the SAME channel file (updateInfoBuilder
    // getUpdateInfoFileName → latest-linux.yml), so the deb leg overwrote the
    // AppImage entry and AppImageUpdater's findFile(…, "AppImage") returned
    // undefined — AppImage self-update could never install. PublishManager
    // getPublishConfigs returns null for a target whose `publish` is null,
    // which also skips writing that target's update info entirely.
    expect(build.deb.publish).toBeNull();
    expect(build.linux.publish).toBeUndefined();
    expect(build.linux.target).toContain('AppImage');
  });
});

describe('launcher linux desktop entry', () => {
  // Linux icon bug: the AppImage's embedded .desktop points at AppRun
  // paths that die with the squashfs, and Wayland/GTK docks match windows
  // via StartupWMClass — without a corrected entry the app is a generic
  // icon (or invisible) in the launcher.
  const appPath = '/home/test/.finevibe/app/FineVibe.AppImage';

  function builtEntry() {
    const { exports } = loadLauncher();
    return exports.buildDesktopEntry(
      [
        '[Desktop Entry]',
        'Name=FineVibe',
        'Type=Application',
        'Exec=AppRun --no-sandbox %U',
        'Icon=old-icon',
        'Categories=Development;IDE;',
        'MimeType=x-scheme-handler/finevibe;',
        'Comment=A terminal-centric IDE for AI CLI tools',
      ].join('\n'),
      appPath,
    );
  }

  // Desktop Entry Specification, "The Exec key": double quotes are the only
  // quoting; the string layer of the file then doubles every backslash.
  it('quotes and escapes the program the way the spec reads it back', () => {
    const { exports } = loadLauncher();
    const exec = (p: string) => exports.buildDesktopEntry('', p).split('\n').find((line: string) => line.startsWith('Exec='));
    expect(exec('/home/u/a b/F.AppImage')).toBe('Exec=env APPIMAGE_EXTRACT_AND_RUN=1 "/home/u/a b/F.AppImage" %U');
    expect(exec('/home/$a%/F')).toBe('Exec=env APPIMAGE_EXTRACT_AND_RUN=1 "/home/\\\\$a%%/F" %U');
  });

  it('rewrites Exec to the absolute AppImage path and forces Icon=finevibe', () => {
    const text = builtEntry();
    expect(text).toContain(`Exec=env APPIMAGE_EXTRACT_AND_RUN=1 "${appPath}" --no-sandbox %U`);
    expect(text).not.toContain('AppRun');
    expect(text).toContain('Icon=finevibe');
    expect(text).not.toContain('Icon=old-icon');
  });

  // Row 54: only the Exec PROGRAM is replaced. electron-builder ships the
  // AppImage entry as `Exec=AppRun --no-sandbox %U` (the bundled
  // chrome-sandbox is 0755 non-setuid), and the old wholesale replacement
  // dropped --no-sandbox: on distros restricting unprivileged user
  // namespaces the sandbox helper aborts before any window appears.
  it('carries every embedded Exec argument onto the installed path', () => {
    const { exports } = loadLauncher();
    const text = exports.buildDesktopEntry(
      '[Desktop Entry]\nExec=/opt/FineVibe/AppRun --no-sandbox --ozone-platform-hint=auto %U\n',
      appPath,
    );
    expect(text).toContain(`Exec=env APPIMAGE_EXTRACT_AND_RUN=1 "${appPath}" --no-sandbox --ozone-platform-hint=auto %U`);
    expect(text).not.toContain('/opt/FineVibe/AppRun');
  });

  it('drops --appimage-extract-and-run when the env prefix already says it', () => {
    const { exports } = loadLauncher();
    const text = exports.buildDesktopEntry(
      '[Desktop Entry]\nExec=AppRun --appimage-extract-and-run --no-sandbox %U\n',
      appPath,
    );
    expect(text).toContain(`Exec=env APPIMAGE_EXTRACT_AND_RUN=1 "${appPath}" --no-sandbox %U`);
    expect(text).not.toContain('--appimage-extract-and-run');
  });

  it('adds StartupWMClass=FineVibe and preserves unrelated keys', () => {
    const text = builtEntry();
    expect(text).toContain('StartupWMClass=FineVibe');
    expect(text).toContain('Name=FineVibe');
    expect(text).toContain('Categories=Development;IDE;');
    expect(text).toContain('MimeType=x-scheme-handler/finevibe;');
    expect(text).toContain('Comment=A terminal-centric IDE for AI CLI tools');
  });

  // DEFECT 53: the env prefix is UNCONDITIONAL (default), mirroring the
  // launcher's own spawn — /dev/fuse says nothing about libfuse2, so desktop
  // launches must not mount either. The mount path is the opt-in, and the
  // launcher passes it only for FINEVIBE_APPIMAGE_MOUNT=1.
  it('prefixes Exec with env APPIMAGE_EXTRACT_AND_RUN=1 by default', () => {
    const { exports } = loadLauncher();
    const text = exports.buildDesktopEntry('[Desktop Entry]\nExec=AppRun %U\n', appPath);
    expect(text).toContain(`Exec=env APPIMAGE_EXTRACT_AND_RUN=1 "${appPath}" %U`);
    expect(text).not.toContain(`\nExec="${appPath}" %U\n`);
    expect(text).toContain('Icon=finevibe');
  });

  it('leaves Exec bare when the FUSE mount path is opted into', () => {
    const { exports } = loadLauncher();
    const text = exports.buildDesktopEntry('[Desktop Entry]\nExec=AppRun %U\n', appPath, true);
    expect(text).toContain(`Exec="${appPath}" %U`);
    expect(text).not.toContain('APPIMAGE_EXTRACT_AND_RUN');
  });

  it('generates a valid base entry from empty embedded content', () => {
    const { exports } = loadLauncher();
    const text = exports.buildDesktopEntry('', appPath);
    expect(text).toContain('[Desktop Entry]');
    expect(text).toContain('Name=FineVibe');
    expect(text).toContain('Type=Application');
    expect(text).toContain('Categories=Development;');
    expect(text).toContain('Terminal=false');
    expect(text).toContain('Comment=A terminal-centric IDE for AI CLI tools');
    expect(text).toContain(`Exec=env APPIMAGE_EXTRACT_AND_RUN=1 "${appPath}" %U`);
    expect(text).toContain('Icon=finevibe');
    expect(text).toContain('StartupWMClass=FineVibe');
  });
});

describe('launcher linux desktop install', () => {
  // The DE only surfaces apps whose .desktop and icons live under
  // $XDG_DATA_HOME; installDesktopIntegration writes them from an
  // --appimage-extract fixture. No AppImage is executed and no network
  // is touched: the fixture is plain files under os.tmpdir().
  const appPath = '/home/test/.finevibe/app/FineVibe.AppImage';

  it('copies hicolor icons to the same relpath and writes the rewritten entry', () => {
    const { exports } = loadLauncher({ fs: fs as unknown as Record<string, unknown> });
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'finevibe-desktop-test-'));
    try {
      const share = path.join(root, 'squashfs-root', 'usr', 'share');
      const iconsDir = path.join(share, 'icons', 'hicolor', '256x256', 'apps');
      fs.mkdirSync(iconsDir, { recursive: true });
      fs.writeFileSync(path.join(iconsDir, 'X.png'), 'png-bytes');
      const appsDir = path.join(share, 'applications');
      fs.mkdirSync(appsDir, { recursive: true });
      fs.writeFileSync(
        path.join(appsDir, 'finevibe.desktop'),
        ['[Desktop Entry]', 'Name=FineVibe', 'Exec=AppRun %U', 'MimeType=x-scheme-handler/finevibe;'].join('\n'),
      );

      const dataDir = path.join(root, 'data');
      exports.installDesktopIntegration({ appPath, extractRoot: path.join(root, 'squashfs-root'), dataDir });

      expect(
        fs.readFileSync(path.join(dataDir, 'icons', 'hicolor', '256x256', 'apps', 'X.png'), 'utf8'),
      ).toBe('png-bytes');
      const desktop = fs.readFileSync(path.join(dataDir, 'applications', 'finevibe.desktop'), 'utf8');
      // DEFECT 53: installed entries take the extract-and-run path by default.
      expect(desktop).toContain(`Exec=env APPIMAGE_EXTRACT_AND_RUN=1 "${appPath}" %U`);
      expect(desktop).toContain('Icon=finevibe');
      expect(desktop).toContain('StartupWMClass=FineVibe');
      expect(desktop).toContain('MimeType=x-scheme-handler/finevibe;');

      // …and keep honoring the explicit mount opt-in.
      exports.installDesktopIntegration({
        appPath, extractRoot: path.join(root, 'squashfs-root'), dataDir, useFuseMount: true,
      });
      expect(
        fs.readFileSync(path.join(dataDir, 'applications', 'finevibe.desktop'), 'utf8'),
      ).toContain(`Exec="${appPath}" %U`);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('tolerates a missing icon tree and desktop file', () => {
    const { exports } = loadLauncher({ fs: fs as unknown as Record<string, unknown> });
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'finevibe-desktop-test-'));
    try {
      const dataDir = path.join(root, 'data');
      exports.installDesktopIntegration({ appPath, extractRoot: path.join(root, 'squashfs-root'), dataDir });
      const desktop = fs.readFileSync(path.join(dataDir, 'applications', 'finevibe.desktop'), 'utf8');
      expect(desktop).toContain('[Desktop Entry]');
      expect(desktop).toContain('Name=FineVibe');
      expect(desktop).toContain(`Exec=env APPIMAGE_EXTRACT_AND_RUN=1 "${appPath}" %U`);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('published launcher manifest', () => {
  // P2-14 (audit plan §6): the npm package is the thin launcher — a
  // downloader for the packaged app (bin/finevibe.js never links any of
  // the app's runtime deps). The PUBLISHED manifest must carry zero app
  // dependencies: shipping them made `npm i -g finevibe` resolve 16 app
  // packages and compile native modules (better-sqlite3, node-pty) on the
  // user's machine. P2-6: the publish step must run with --provenance,
  // which needs the runner's OIDC id-token. These tests pin the
  // publish-npm job contract in release.yml; they are the gate for the
  // manifest strip living in CI (the repo's own package.json keeps
  // "dependencies" for the electron-builder app package).
  const releaseWorkflow = fs.readFileSync(
    path.join(process.cwd(), '.github', 'workflows', 'release.yml'),
    'utf8',
  );
  // publish-npm is the last job in the file; slice from its key to EOF.
  const npmJob = releaseWorkflow.slice(releaseWorkflow.indexOf('  publish-npm:'));

  it('ships only bin/ plus docs in the tarball', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8'));
    expect(pkg.files).toEqual(['bin/', 'README.md', 'LICENSE', 'THIRD-PARTY-NOTICES.md']);
    // The MIT license of the code FineVibe grew from asks for its notice in every copy.
    expect(pkg.build.extraResources).toEqual(['LICENSE', 'THIRD-PARTY-NOTICES.md']);
    expect(pkg.bin).toEqual({ finevibe: 'bin/finevibe.js' });
  });

  it('strips app dependencies from the manifest handed to npm', () => {
    expect(npmJob).toMatch(/delete pkg\.dependencies/);
    expect(npmJob).toMatch(/delete pkg\.devDependencies/);
    expect(npmJob).toMatch(/delete pkg\.scripts/);
  });

  it('publishes with provenance and the OIDC token permission', () => {
    expect(npmJob).toMatch(/npm publish --provenance/);
    expect(npmJob).toMatch(/id-token: write/);
  });
});

describe('release workflow packaging gates', () => {
  // Audit rows 61 / 62 / 52 are release-leg step ORDERS that only a GitHub
  // runner can execute, so they are pinned here against the same YAML the
  // runner reads: the ABI flip must sit between install and packaging (61),
  // the Apple credential gate must precede the build and the stapler check
  // must not be gated on the credential it polices (62), and the linux gate
  // must pin the AppImage name the launcher downloads (52, paired with
  // getAssetName above). Each assertion fails on the pre-fix file.
  const releaseWorkflow = fs.readFileSync(
    path.join(process.cwd(), '.github', 'workflows', 'release.yml'),
    'utf8',
  );

  function jobSlice(job: string): string {
    const header = releaseWorkflow.indexOf(`\n  ${job}:\n`);
    expect(header, `release.yml has no "${job}" job`).toBeGreaterThan(-1);
    const body = releaseWorkflow.slice(header + `\n  ${job}:\n`.length);
    // Job bodies indent at 4+ spaces; the first 2-space key is the next job.
    const next = body.search(/^ {2}\S/m);
    return next === -1 ? body : body.slice(0, next);
  }

  function stepIndex(jobBody: string, needle: string): number {
    const index = jobBody.indexOf(needle);
    expect(index, `release.yml job has no "${needle}"`).toBeGreaterThan(-1);
    return index;
  }

  it('runs the windows suite on the Node ABI and retargets Electron before packaging', () => {
    // `npm ci` postinstall builds better-sqlite3 for the Electron ABI, so
    // without the rebuild step vitest silently skips the chrome-import suites;
    // without the restore step @electron/rebuild skips the module back (its
    // build/Release/.forge-meta still names the Electron ABI) and the app
    // packages a Node-ABI binding every user fails to require.
    const win = jobSlice('build-windows');
    const rebuild = stepIndex(win, 'run: npm rebuild better-sqlite3');
    const tests = stepIndex(win, 'run: npm test');
    const restore = stepIndex(win, 'npx electron-builder install-app-deps');
    const pack = stepIndex(win, 'npx electron-builder --win');
    expect(rebuild).toBeLessThan(tests);
    expect(tests).toBeLessThan(restore);
    expect(restore).toBeLessThan(pack);
    expect(win).toMatch(/rmSync\([^)]*\.forge-meta/);
  });

  it('gates release and artifacts-only dev builds on the shared test gates before bump/tag', () => {
    // The prepare job is the gate leg for both a real release and the
    // artifacts_only dev build: docs:check, build+icons freshness, typecheck,
    // Node-ABI rebuild, unit suite + coverage floor and contained E2E must all
    // run before npm version/changelog/commit/tag; artifacts_only skips only
    // those bump/tag/publish steps, not the gates.
    const prepare = jobSlice('prepare');
    const rebuild = stepIndex(prepare, 'run: npm rebuild better-sqlite3');
    const coverage = stepIndex(prepare, 'run: npm run test:coverage');
    const e2e = stepIndex(prepare, 'run: npm run test:e2e:docker');
    const typecheck = stepIndex(prepare, 'run: npm run typecheck');
    const docs = stepIndex(prepare, 'run: npm run docs:check');
    const build = stepIndex(prepare, 'run: npm run build && npm run icons && git diff --exit-code -- build/');
    const bump = stepIndex(prepare, 'npm version "$VERSION_INPUT"');
    expect(rebuild).toBeLessThan(coverage);
    expect(coverage).toBeLessThan(e2e);
    expect(e2e).toBeLessThan(bump);
    expect(typecheck).toBeLessThan(bump);
    expect(docs).toBeLessThan(bump);
    expect(build).toBeLessThan(bump);
    expect(prepare).not.toContain('run: npm test\n');
    for (const name of [
      'Rebuild better-sqlite3 for the Node ABI',
      'Run tests and coverage floor',
      'Contained E2E',
      'Typecheck',
      'Doc pointer and index check',
      'Build and verify icon masters',
    ]) {
      expect(prepare).not.toMatch(new RegExp(`name: ${name}\\n\\s+if: inputs\\.artifacts_only`));
    }
  });

  it('leaves the linux leg to the suite prepare ran, with native modules on the Electron ABI', () => {
    const linux = jobSlice('build-linux');
    expect(linux).toContain('needs: [prepare]');
    expect(linux).not.toContain('npm test');
    expect(linux).not.toContain('npm rebuild better-sqlite3');
    expect(stepIndex(linux, 'run: npx electron-builder install-app-deps'))
      .toBeLessThan(stepIndex(linux, 'npx electron-builder --linux'));
  });

  it('runs the same checks on every OS, with macOS apart so a missing Mac cannot fail CI', () => {
    const read = (name: string) => fs.readFileSync(path.join(process.cwd(), '.github', 'workflows', name), 'utf8');
    const [ci, mac] = [read('ci.yml'), read('ci-macos.yml')];
    for (const workflow of [ci, mac]) expect(workflow).toContain('uses: ./.github/workflows/checks.yml');
    expect(ci).toContain('os: [ubuntu-latest, windows-2022]');
    expect(mac).toContain('os: macos-latest');
  });

  it('runs the full docs gate and one unit suite per leg in checks.yml', () => {
    const ci = fs.readFileSync(path.join(process.cwd(), '.github', 'workflows', 'checks.yml'), 'utf8');
    const docs = stepIndex(ci, 'run: npm run docs:check');
    const rebuild = stepIndex(ci, 'run: npm rebuild better-sqlite3');
    const coverage = stepIndex(ci, 'run: npm run test:coverage');
    expect(docs).toBeLessThan(stepIndex(ci, 'run: npm ci'));
    expect(rebuild).toBeLessThan(coverage);
    expect(ci).not.toMatch(/run: npm test\s/);
  });

  it('gates every local package script on the shared checks', () => {
    const { scripts } = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8'));
    for (const gate of ['docs:check', 'typecheck', 'test:coverage']) {
      expect(scripts['test:gates']).toContain(`npm run ${gate}`);
    }
    for (const name of ['pack', 'dist', 'dist:win:local']) {
      expect(scripts[name], name).toMatch(/^npm run test:gates && /);
    }
  });

  it('fails a mac release before the build when notarization credentials are missing', () => {
    const mac = jobSlice('build');
    const gate = stepIndex(mac, 'name: Verify notarization credentials');
    expect(mac.slice(0, gate)).toContain('actions/checkout@v4');
    expect(gate).toBeLessThan(stepIndex(mac, 'run: npm ci'));
    expect(gate).toBeLessThan(stepIndex(mac, 'npx electron-builder --publish never'));
    const gateStep = mac.slice(gate, stepIndex(mac, 'run: npm ci'));
    // The artifacts_only input is the manual exception; both Apple auth shapes
    // app-builder-lib accepts must be honoured, and the job env must hand every
    // one of them to both this gate and electron-builder.
    expect(gateStep).toMatch(/^ {8}if: inputs\.artifacts_only != true$/m);
    expect(gateStep).toContain('APPLE_API_ISSUER');
    const jobEnv = mac.slice(0, stepIndex(mac, 'steps:'));
    for (const name of ['APPLE_ID', 'APPLE_APP_SPECIFIC_PASSWORD', 'APPLE_TEAM_ID', 'APPLE_API_KEY', 'APPLE_API_KEY_ID', 'APPLE_API_ISSUER', 'APPLE_KEYCHAIN', 'APPLE_KEYCHAIN_PROFILE']) {
      expect(jobEnv, `mac job env must export ${name}`).toContain(`${name}: \${{ secrets.`);
    }
  });

  it('staples and spctl-checks every release build, not only when APPLE_ID is set', () => {
    const mac = jobSlice('build');
    const start = stepIndex(mac, 'name: Verify notarization and Gatekeeper acceptance');
    const gateStep = mac.slice(start, mac.indexOf('run: |', start));
    const ifLine = gateStep.split('\n').find((line) => line.trim().startsWith('if:')) ?? '';
    expect(ifLine.trim()).toBe('if: inputs.artifacts_only != true');
  });

  it('asserts the exact AppImage filename the launcher downloads', () => {
    // electron-builder expands ${arch} per target extension: the AppImage is
    // x86_64, the deb amd64. Whichever side renames, every fresh linux install
    // 404s — so the linux verify gate must pin the launcher's own spelling.
    // The expected name is derived INDEPENDENTLY from build.linux.artifactName
    // (builder-util getArtifactArchName: Arch.x64 + AppImage → x86_64), so the
    // launcher and the workflow cannot drift together to a wrong-but-matching
    // spelling — the exact way the amd64 bug originally shipped green.
    const build = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8')).build;
    const expected = build.linux.artifactName
      .replace('${version}', '1.2.3')
      .replace('${ext}', 'AppImage')
      .replace('${arch}', 'x86_64');
    const requested = launcherSource.match(/FineVibe-\$\{version\}-linux-([a-z0-9_]+)\.AppImage/);
    expect(requested, 'launcher does not request a linux AppImage by name').not.toBeNull();
    expect(`FineVibe-1.2.3-linux-${requested![1]}.AppImage`, 'launcher name must equal the builder-derived name').toBe(expected);
    expect(jobSlice('build-linux')).toContain(`-linux-${requested![1]}.AppImage`);
  });
});
