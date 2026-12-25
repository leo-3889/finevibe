#!/usr/bin/env node

const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync, spawn } = require('child_process');
const os = require('os');

const { version } = require('../package.json');
const APP_DIR = path.join(os.homedir(), '.finevibe', 'app');
const VERSION_FILE = path.join(APP_DIR, 'version.json');
const isWin = process.platform === 'win32';
const isMac = process.platform === 'darwin';
const appPathForPlatform = () => {
  if (isWin) return path.join(APP_DIR, 'FineVibe.exe');
  if (isMac) return path.join(APP_DIR, 'FineVibe.app');
  return path.join(APP_DIR, 'FineVibe.AppImage');
};
const APP_PATH = appPathForPlatform();
// P1-7 (audit plan §1(iv), FORK identity): releases come ONLY from the fork
// repo named by FINEVIBE_RELEASE_REPO. There is no built-in default — an
// unset/malformed value means no feed, and a download then fails closed
// rather than silently pulling upstream bytes into a fork install. The
// packaged auto-updater differs: it defaults to the feed electron-builder
// bakes into resources/app-update.yml and treats this variable as an
// override, while the launcher ships no such file, so here it is mandatory.
function parseReleaseRepo(value) {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  return /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(trimmed) ? trimmed : null;
}
const REPO = parseReleaseRepo(process.env.FINEVIBE_RELEASE_REPO);
const RELEASES_URL = REPO ? `https://github.com/${REPO}/releases` : null;
const RELEASE_API_URL = REPO
  ? `https://api.github.com/repos/${REPO}/releases/tags/v${version}`
  : null;

function getAssetName() {
  if (isWin) {
    // Row 67: release.yml builds Windows with `--win … --x64` only, so no
    // `FineVibe-<v>-win-arm64.zip` asset exists. Requesting it gave every
    // Windows-on-ARM install a misleading "Release v<version> not found" 404.
    // Refuse early with the real reason; drop this guard when an arm64 leg
    // ships (audit row 86 tracks the Windows artifact matrix).
    if (process.arch === 'arm64') {
      throw new Error(
        `No Windows arm64 release asset is published: FineVibe ships win-x64 only (which runs under Windows on ARM emulation). ` +
        `Install the x64 build from ${RELEASES_URL ?? 'the GitHub releases (FINEVIBE_RELEASE_REPO)'}, or build from source.`,
      );
    }
    return `FineVibe-${version}-win-x64.zip`;
  }
  if (isMac) {
    return process.arch === 'arm64'
      ? `FineVibe-${version}-arm64-mac.zip`
      : `FineVibe-${version}-mac.zip`;
  }
  // electron-builder expands ${arch} per target extension
  // (builder-util getArtifactArchName): x64 AppImages are published as
  // `x86_64`, debs as `amd64`. Requesting `amd64`/`x64` here 404s every
  // fresh linux install. main() restricts linux to x64, so x86_64 is the
  // only published AppImage name.
  return `FineVibe-${version}-linux-x86_64.AppImage`;
}

function getInstalledVersion() {
  try {
    const data = JSON.parse(fs.readFileSync(VERSION_FILE, 'utf8'));
    return data.version;
  } catch {
    return null;
  }
}

// C4S-11: a half-open TCP connection (proxy dies mid-handshake, Wi-Fi drop)
// made https.get wait forever — the launcher hung with no progress and the
// DOWNLOAD_ATTEMPTS retry / fail-closed paths never fired. Destroy the
// socket after 30 s of inactivity so the request rejects and the caller
// sees a real error.
const SOCKET_TIMEOUT_MS = 30_000;

// A response nobody reads still needs an 'error' listener: a reset while it
// drains would otherwise crash the launcher.
function discardBody(res) {
  res.on('error', () => {});
  res.resume();
}

function followRedirects(url, maxRedirects = 10, headers = {}) {
  return new Promise((resolve, reject) => {
    if (maxRedirects <= 0) {
      return reject(new Error('Too many redirects'));
    }
    // Never downgrade to http: only https targets are followed.
    if (!url.startsWith('https://')) {
      return reject(new Error(`Refusing non-HTTPS download URL: ${url}`));
    }
    const req = https.get(url, { headers: { 'User-Agent': 'finevibe-cli', ...headers } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        discardBody(res);
        let nextUrl;
        try {
          nextUrl = new URL(res.headers.location, url).href;
        } catch {
          return reject(new Error(`Invalid redirect location from ${url}`));
        }
        resolve(followRedirects(nextUrl, maxRedirects - 1, headers));
      } else {
        resolve(res);
      }
    });
    // The timer rides the response socket too: a stall mid-download (the
    // piped body shares this socket) destroys it and surfaces as res
    // 'error', which download() already turns into cleanup + reject.
    req.setTimeout(SOCKET_TIMEOUT_MS, () => {
      req.destroy(new Error(`Socket idle for ${SOCKET_TIMEOUT_MS / 1000}s: ${url}`));
    });
    req.on('error', reject);
  });
}

function getJson(url) {
  return followRedirects(url, 10, { Accept: 'application/vnd.github+json' }).then((res) => {
    if (res.statusCode !== 200) {
      discardBody(res);
      throw new Error(`GitHub API responded with status ${res.statusCode}`);
    }
    return new Promise((resolve, reject) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('error', reject);
      res.on('end', () => {
        try {
          resolve(JSON.parse(body));
        } catch (err) {
          reject(new Error(`GitHub API returned invalid JSON: ${err.message}`));
        }
      });
    });
  });
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(file);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

// Returns 'ok' (digest published and matched), 'mismatch' (published and
// differs), or 'unavailable' (nothing to verify against: asset absent from
// the release metadata, no digest published, or the API request failed).
// P2-2: 'unavailable' is NOT a pass — see download()'s refuse-and-redownload
// loop; unverified bytes are never extracted.
async function verifyAssetDigest(tmpFile, assetName) {
  let digest;
  try {
    const release = await getJson(RELEASE_API_URL);
    const assets = Array.isArray(release.assets) ? release.assets : [];
    const asset = assets.find((a) => a && a.name === assetName);
    if (!asset) {
      console.log(`Asset ${assetName} not found in release metadata; checksum cannot be verified.`);
      return 'unavailable';
    }
    if (typeof asset.digest !== 'string' || !/^sha256:[0-9a-f]{64}$/i.test(asset.digest)) {
      console.log(`No sha256 digest published for ${assetName}; checksum cannot be verified.`);
      return 'unavailable';
    }
    digest = asset.digest.slice('sha256:'.length).toLowerCase();
  } catch (err) {
    console.log(`Could not fetch release metadata (${err.message}); checksum cannot be verified.`);
    return 'unavailable';
  }
  const actual = await sha256File(tmpFile);
  if (actual !== digest) {
    console.error(`Checksum mismatch for ${assetName}: expected ${digest}, got ${actual}.`);
    return 'mismatch';
  }
  console.log('Checksum verified.');
  return 'ok';
}

// Per-process names are not reused, so a killed launcher leaves its download or
// its folders behind. A day old means no launcher is still using them.
const LEFTOVER_MAX_AGE_MS = 24 * 60 * 60 * 1000;

function sweepLeftovers() {
  try {
    // A `.old-*` folder can hold the only working copy after a failed rollback.
    const appInstalled = fs.existsSync(APP_PATH);
    for (const name of fs.readdirSync(APP_DIR)) {
      if (!/\.tmp$|^\.new-\d+$/.test(name) && !(appInstalled && /^\.old-\d+$/.test(name))) continue;
      const target = path.join(APP_DIR, name);
      if (Date.now() - fs.statSync(target).mtimeMs < LEFTOVER_MAX_AGE_MS) continue;
      fs.rmSync(target, { recursive: true, force: true });
    }
  } catch {
    // Cosmetic: a locked leftover is retried on the next download.
  }
}

const DOWNLOAD_ATTEMPTS = 2;

// P2-2: a download is installable only when the published sha256 digest
// confirms it. Mismatched bytes are corrupt or hostile; a missing digest
// (asset absent, none published, API outage) means we CANNOT prove the
// bytes are the real app. Both cases: delete, redownload, re-verify; after
// DOWNLOAD_ATTEMPTS attempts refuse the install — never extract unverified
// bytes, and never silently continue.
async function download(assetName) {
  const url = `${RELEASES_URL}/download/v${version}/${assetName}`;
  // Per process: a second launcher started meanwhile must not overwrite bytes
  // this one has already verified.
  const tmpFile = path.join(APP_DIR, `${assetName}.${process.pid}.tmp`);

  fs.mkdirSync(APP_DIR, { recursive: true });
  sweepLeftovers();

  for (let attempt = 1; attempt <= DOWNLOAD_ATTEMPTS; attempt++) {
    fs.rmSync(tmpFile, { force: true });

    console.log(`Downloading FineVibe v${version} for ${process.platform}-${process.arch}...`);

    const res = await followRedirects(url);

    if (res.statusCode === 404) {
      throw new Error(`Release v${version} not found. Download manually from: ${RELEASES_URL}`);
    }
    if (res.statusCode !== 200) {
      throw new Error(`Download failed with status ${res.statusCode}`);
    }

    const totalBytes = parseInt(res.headers['content-length'], 10) || 0;
    const totalMB = totalBytes ? (totalBytes / 1048576).toFixed(1) : null;

    const zipPath = await new Promise((resolve, reject) => {
      let receivedBytes = 0;
      const file = fs.createWriteStream(tmpFile);

      file.on('error', (err) => {
        res.destroy();
        fs.rmSync(tmpFile, { force: true });
        reject(err);
      });

      res.on('data', (chunk) => {
        receivedBytes += chunk.length;
        if (totalBytes) {
          const pct = Math.round((receivedBytes / totalBytes) * 100);
          const receivedMB = (receivedBytes / 1048576).toFixed(1);
          process.stdout.write(`\r  ${pct}% (${receivedMB}/${totalMB} MB)`);
        }
      });

      res.on('error', (err) => {
        file.destroy();
        fs.rmSync(tmpFile, { force: true });
        reject(err);
      });

      res.pipe(file);

      file.on('finish', () => {
        console.log('\n');
        resolve(tmpFile);
      });
    });

    const verified = await verifyAssetDigest(zipPath, assetName);
    if (verified === 'ok') {
      return zipPath;
    }
    fs.rmSync(tmpFile, { force: true });

    const reason = verified === 'mismatch'
      ? `Checksum mismatch for ${assetName}`
      : `No verifiable sha256 digest for ${assetName}`;
    if (attempt < DOWNLOAD_ATTEMPTS) {
      console.log(`${reason}; redownloading (attempt ${attempt + 1}/${DOWNLOAD_ATTEMPTS}).`);
      continue;
    }
    throw new Error(
      `${reason} after ${DOWNLOAD_ATTEMPTS} attempts. ` +
      `Refusing to install unverified bytes. Download manually from: ${RELEASES_URL}`,
    );
  }
}

// Ceiling for one extraction (a ~200 MB Electron zip on a slow disk). Same
// idiom as the --appimage-extract timeout below.
const EXTRACT_TIMEOUT_MS = 600_000;

function unpackZip(zipPath, destDir) {
  if (!isWin) {
    execFileSync('unzip', ['-oq', zipPath, '-d', destDir], { stdio: 'ignore' });
    return;
  }
  // Rows 68 + 106: the paths travel as environment variables and the script as
  // `-EncodedCommand` (UTF-16LE -> base64), so no `$HOME`, quote or `[ ]` in a
  // profile path is ever parsed as PowerShell syntax. ZipFile and not
  // Expand-Archive: that cmdlet refuses any name that does not end in `.zip`
  // (the download is a `.tmp`) and reads `[ ]` in a path as a wildcard.
  const script = "$ErrorActionPreference = 'Stop'; " +
    'Add-Type -AssemblyName System.IO.Compression.FileSystem; ' +
    '[System.IO.Compression.ZipFile]::ExtractToDirectory($env:FV_ZIP, $env:FV_DIR)';
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  execFileSync('powershell', ['-NoProfile', '-EncodedCommand', encoded], {
    stdio: 'ignore',
    timeout: EXTRACT_TIMEOUT_MS,
    env: { ...process.env, FV_ZIP: zipPath, FV_DIR: destDir },
  });
}

// Windows holds a freshly written file for a moment while it is scanned.
function renameWithRetry(from, to) {
  for (let attempt = 1; ; attempt++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (err) {
      if (attempt >= 10 || !['EPERM', 'EBUSY', 'EACCES'].includes(err.code)) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
    }
  }
}

// Move every unpacked entry into APP_DIR, keeping what it replaces until all of
// them are in place. Any failure (a file held open by a running FineVibe) puts
// the previous app back.
function swapIn(newDir, oldDir) {
  const moved = [];
  fs.mkdirSync(oldDir, { recursive: true });
  try {
    for (const name of fs.readdirSync(newDir)) {
      const dest = path.join(APP_DIR, name);
      const entry = { dest, saved: null };
      if (fs.existsSync(dest)) {
        renameWithRetry(dest, path.join(oldDir, name));
        entry.saved = path.join(oldDir, name);
      }
      moved.push(entry);
      renameWithRetry(path.join(newDir, name), dest);
    }
  } catch (err) {
    for (const { dest, saved } of moved.reverse()) {
      fs.rmSync(dest, { recursive: true, force: true });
      if (saved) renameWithRetry(saved, dest);
    }
    throw new Error(`Could not replace the installed app (${err.message}). Close FineVibe and try again.`);
  }
  try {
    fs.rmSync(oldDir, { recursive: true, force: true });
  } catch {
    // Still in use; sweepLeftovers removes it on a later download.
  }
}

// The installed app is only replaced once the new one is completely unpacked.
function extract(zipPath) {
  console.log('Extracting...');

  if (!isMac && !isWin) {
    // The download IS the app; rename replaces the old file in one step.
    fs.chmodSync(zipPath, 0o755);
    fs.renameSync(zipPath, APP_PATH);
  } else {
    const newDir = path.join(APP_DIR, `.new-${process.pid}`);
    try {
      fs.rmSync(newDir, { recursive: true, force: true });
      fs.mkdirSync(newDir, { recursive: true });
      unpackZip(zipPath, newDir);
      if (!fs.existsSync(path.join(newDir, path.basename(APP_PATH)))) {
        throw new Error(`The downloaded archive has no ${path.basename(APP_PATH)}.`);
      }
      swapIn(newDir, path.join(APP_DIR, `.old-${process.pid}`));
    } finally {
      fs.rmSync(newDir, { recursive: true, force: true });
      fs.rmSync(zipPath, { force: true });
    }
  }

  // Clear macOS quarantine flag
  if (isMac) {
    try {
      execFileSync('xattr', ['-rd', 'com.apple.quarantine', APP_PATH], { stdio: 'ignore' });
    } catch {
      // xattr may fail if no quarantine attribute
    }
  }

  fs.writeFileSync(VERSION_FILE, JSON.stringify({ version }));

  // Desktop integration runs after the version stamp so a failed install
  // is never mistaken for a completed one; Linux AppImage only.
  if (!isWin && !isMac) linuxDesktopIntegration();
  console.log('Done.');
}

// DEFECT 53: /dev/fuse is NOT a mount-capability probe. AppImages up to 4.0.1
// dlopen a libfuse2 that Ubuntu 24.04+ no longer ships, and newer ones need a
// working fusermount3; either way a failed mount is a start with no window.
// Extract-and-run is therefore the UNCONDITIONAL default: launch
// sets APPIMAGE_EXTRACT_AND_RUN=1 and the installed .desktop carries the same
// env prefix — works on every distro, costs a temp copy per launch. The FUSE
// mount path is opt-in only: FINEVIBE_APPIMAGE_MOUNT=1 on a system that has
// /dev/fuse (the probe survives purely as that opt-in's precondition).
function appimageMountRequested() {
  return process.env.FINEVIBE_APPIMAGE_MOUNT === '1' && fs.existsSync('/dev/fuse');
}

// Linux desktop integration: the launcher drops a bare AppImage into
// ~/.finevibe/app, so the DE never receives a .desktop entry or icons —
// Wayland/GTK docks match windows via StartupWMClass and show a generic
// icon. Extract the AppImage's own entry/icons into $XDG_DATA_HOME.
// Pure: rewrite the embedded .desktop text for the installed AppImage.
// The Exec PROGRAM is replaced (AppRun-relative paths die once the squashfs
// is gone) but its ARGUMENTS are carried over: electron-builder ships the
// AppImage entry as `Exec=AppRun --no-sandbox %U` (the bundled chrome-sandbox
// is 0755 non-setuid), and replacing the line wholesale dropped --no-sandbox
// — on distros that restrict unprivileged user namespaces (Ubuntu's
// apparmor_restrict_unprivileged_userns) the sandbox helper then aborts
// before any window appears. Icon is forced to the installed hicolor theme
// name, StartupWMClass is pinned so docks match the running window. All other
// keys (Name, Comment, Categories, MimeType, …) are preserved.
function buildDesktopEntry(embeddedContent, appPath, useFuseMount = false) {
  const lines = embeddedContent
    ? String(embeddedContent).split(/\r?\n/)
    : [
        '[Desktop Entry]',
        'Name=FineVibe',
        'Type=Application',
        'Categories=Development;',
        'Terminal=false',
        'Comment=A terminal-centric IDE for AI CLI tools',
      ];
  // Everything after the program token except the desktop field codes (%U,
  // %F, …). `env`/`VAR=value` prefixes stay with the program, they are not
  // arguments; --appimage-extract-and-run is dropped when the env prefix is
  // added below, which is the same instruction.
  const embeddedExec = (lines.find((line) => line.startsWith('Exec=')) ?? '').slice('Exec='.length);
  const carriedArgs = embeddedExec
    .split(/\s+/)
    .filter((token) => token)
    .filter((token) => !token.startsWith('%') && token !== 'env')
    .filter((token) => !/AppRun$/.test(token))
    .filter((token) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(token))
    .filter((token) => useFuseMount || token !== '--appimage-extract-and-run');
  const execWords = [
    ...(useFuseMount ? [] : ['env', 'APPIMAGE_EXTRACT_AND_RUN=1']),
    // The desktop-entry tokenizer splits on spaces, so the path is quoted. The
    // spec knows double quotes only. First the Exec layer (backslash before the
    // four special characters, %% for %), then the file's string layer (every
    // backslash doubled).
    `"${appPath.replace(/["`$\\]/g, '\\$&').replace(/%/g, '%%').replace(/\\/g, '\\\\')}"`,
    ...carriedArgs,
    '%U',
  ];
  const forced = {
    Exec: `Exec=${execWords.join(' ')}`,
    Icon: 'Icon=finevibe',
    StartupWMClass: 'StartupWMClass=FineVibe',
  };
  const seen = new Set();
  const out = lines.map((line) => {
    const key = line.slice(0, line.indexOf('='));
    if (line.startsWith(`${key}=`) && Object.prototype.hasOwnProperty.call(forced, key)) {
      seen.add(key);
      return forced[key];
    }
    return line;
  });
  for (const [key, value] of Object.entries(forced)) {
    if (!seen.has(key)) out.push(value);
  }
  return out.join('\n');
}

// Collect hicolor icon files to install: apps/*.png under any size dir,
// plus apps/*.svg under scalable/ (the electron-builder AppImage layout).
function collectIconFiles(dir, rel, out) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out; // missing icon tree is tolerated
  }
  for (const entry of entries) {
    const source = path.join(dir, entry.name);
    const relative = rel ? path.join(rel, entry.name) : entry.name;
    if (entry.isDirectory()) {
      collectIconFiles(source, relative, out);
    } else if (path.basename(path.dirname(relative)) === 'apps') {
      const scalable = path.basename(path.dirname(path.dirname(relative))) === 'scalable';
      if (entry.name.endsWith('.png') || (scalable && entry.name.endsWith('.svg'))) {
        out.push([source, relative]);
      }
    }
  }
  return out;
}

// Install icons + .desktop from an --appimage-extract tree into dataDir
// (the DE's data root). Missing icons/desktop file are tolerated: the
// generated-base entry is still written so the app is findable.
function installDesktopIntegration({ appPath, extractRoot, dataDir, useFuseMount = false }) {
  const share = path.join(extractRoot, 'usr', 'share');
  const iconsDest = path.join(dataDir, 'icons', 'hicolor');
  for (const [source, relative] of collectIconFiles(path.join(share, 'icons', 'hicolor'), '', [])) {
    const target = path.join(iconsDest, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(source, target);
  }
  let embedded = '';
  try {
    const names = fs.readdirSync(path.join(share, 'applications')).filter((n) => n.endsWith('.desktop')).sort();
    if (names.length > 0) embedded = fs.readFileSync(path.join(share, 'applications', names[0]), 'utf8');
  } catch {
    // An AppImage keeps its entry at the image root instead, and that one always
    // passes --no-sandbox. The generated entry leaves the choice to AppRun.
  }
  const entryFile = path.join(dataDir, 'applications', 'finevibe.desktop');
  fs.mkdirSync(path.dirname(entryFile), { recursive: true });
  fs.writeFileSync(entryFile, buildDesktopEntry(embedded, appPath, useFuseMount));
}

// Production wrapper: self-extract the installed AppImage into a temp dir,
// install from the squashfs-root, refresh the DE caches. Entirely
// best-effort — a failure costs desktop integration, never the launch.
function linuxDesktopIntegration() {
  try {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'finevibe-desktop-'));
    try {
      execFileSync(APP_PATH, ['--appimage-extract'], { cwd: tmp, stdio: 'ignore', timeout: 180000 });
      const dataDir = process.env.XDG_DATA_HOME
        || path.join(os.homedir(), '.local', 'share');
      installDesktopIntegration({
        appPath: APP_PATH,
        extractRoot: path.join(tmp, 'squashfs-root'),
        dataDir,
        // Row 129 review: the .desktop is PERMANENT — a one-off
        // FINEVIBE_APPIMAGE_MOUNT=1 must not write a mount-mode Exec that
        // dead-mounts every later desktop launch (defect 53). The opt-in is
        // honored independently at the launcher's own spawn below.
        useFuseMount: false,
      });
      for (const [cmd, arg] of [
        ['update-desktop-database', path.join(dataDir, 'applications')],
        ['gtk-update-icon-cache', path.join(dataDir, 'icons', 'hicolor')],
      ]) {
        try {
          execFileSync(cmd, [arg], { stdio: 'ignore' });
        } catch {
          // cache refresh is cosmetic; the DE picks the files up anyway
        }
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  } catch (err) {
    console.log('Desktop integration skipped: ' + err.message);
  }
}

function launch(args) {
  let child;
  if (isWin) {
    child = spawn(APP_PATH, args, {
      detached: true,
      stdio: 'ignore',
    });
  } else if (isMac) {
    // Row 81: `open <app> --args …` activates the already-running instance
    // (or another registered copy of the same bundle id) and drops the args,
    // so `finevibe <file>` silently no-ops the second time — and `open`
    // drops the caller's environment entirely (row 64). Spawning the bundle
    // binary directly keeps argv and env, matching the win/linux branches;
    // the app's single-instance lock handles a second launch by focusing.
    child = spawn(path.join(APP_PATH, 'Contents', 'MacOS', 'FineVibe'), args, {
      detached: true,
      stdio: 'ignore',
    });
  } else {
    // Always extract-and-run (DEFECT 53): a bare spawn dies where the
    // mount fails, so the mount path only runs on explicit opt-in.
    const options = { detached: true, stdio: 'ignore' };
    if (!appimageMountRequested()) {
      options.env = { ...process.env, APPIMAGE_EXTRACT_AND_RUN: '1' };
    }
    child = spawn(APP_PATH, args, options);
  }
  // Without a listener a missing or blocked executable ends in a raw stack trace.
  child.on('error', (err) => {
    console.error(`Error: could not start FineVibe (${err.message}). Run \`finevibe --update\` to reinstall it.`);
    process.exit(1);
  });
  child.unref();
}

async function main() {
  const args = process.argv.slice(2);

  if (args.includes('--help') || args.includes('-h')) {
    console.log(`FineVibe v${version} — Terminal-centric IDE for AI-powered CLI tools

Usage: finevibe [options]

Options:
  --update    Force re-download of the latest app build
  --version   Print version and exit
  --help      Show this help message

Any other arguments are forwarded to the FineVibe app.`);
    return;
  }

  if (args.includes('--version') || args.includes('-v')) {
    const installed = getInstalledVersion();
    console.log(`finevibe v${version} (app: ${installed ? `v${installed}` : 'not installed'})`);
    return;
  }

  if (!isMac && !isWin && process.platform !== 'linux') {
    // C4S-10: never hardcode a repo URL — the feed is exactly RELEASES_URL
    // (P1-7 fork policy); with no feed configured, point at the env var.
    console.error(`Unsupported platform ${process.platform}. Download from: ${RELEASES_URL ?? 'the GitHub releases of the repository set in FINEVIBE_RELEASE_REPO (see README.md)'}`);
    process.exit(1);
  }
  if (process.platform === 'linux' && process.arch !== 'x64') {
    throw new Error(`No Linux ${process.arch} release asset is published; use an x64 system or build from source.`);
  }

  const assetName = getAssetName();
  const forceUpdate = args.includes('--update');
  const passthroughArgs = args.filter((a) => a !== '--update');

  const installedVersion = getInstalledVersion();
  const needsDownload = forceUpdate || installedVersion !== version || !fs.existsSync(APP_PATH);

  if (needsDownload) {
    if (!REPO) {
      throw new Error(
        'No release feed configured: FINEVIBE_RELEASE_REPO is unset or not "owner/repo". ' +
        'Refusing to download from a default repository — set FINEVIBE_RELEASE_REPO to the ' +
        'fork repository that publishes these releases (see README.md).',
      );
    }
    const zipPath = await download(assetName);
    extract(zipPath);
  }

  launch(passthroughArgs);
}

// Exposed for tests (npm-launcher.test.ts); never imported in production.
if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    REPO,
    RELEASES_URL,
    RELEASE_API_URL,
    getAssetName,
    followRedirects,
    getJson,
    sha256File,
    verifyAssetDigest,
    download,
    extract,
    buildDesktopEntry,
    installDesktopIntegration,
  };
}

main().catch((err) => {
  console.error(`Error: ${err.message}`);
  process.exit(1);
});
