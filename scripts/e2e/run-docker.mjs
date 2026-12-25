#!/usr/bin/env node
/**
 * Contained E2E runner. One named container, reused run after run.
 *
 * Container policy:
 *   - exactly ONE long-lived container (`finevibe-e2e-run`), reused; a fresh
 *     container is only created when it does not exist, and `--rebuild` (or a
 *     missing image) is the only thing that rebuilds the image
 *   - any extra containers of this image are swept before and after a run
 *   - source is COPIED into the container (`docker cp` after wiping the old
 *     copy), never mounted: the suite cannot write back into the host tree
 *   - `--network none`, no docker socket, no --privileged
 *   - interactive cleanup inside the container after every run: the seeded
 *     `~/.finevibe` and project dir are removed, so the next run starts clean
 *
 * Host-impact gate: `git status --porcelain` and `~/.finevibe/state.json`
 * (size + mtime) are snapshotted before/after. Any change fails the run.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const IMAGE = 'finevibe-e2e';
const CONTAINER = 'finevibe-e2e-run';
const STATE_FILE = path.join(os.homedir(), '.finevibe', 'state.json');
const REBUILD = process.argv.includes('--rebuild');

// Files the container needs beyond what the image already carries. node_modules
// stays in the image (npm ci ran at build time); only source and configs ride
// across on each run.
const COPY = ['src', 'scripts', 'package.json', 'package-lock.json', 'tsconfig.json',
  'tsconfig.main.json', 'tsconfig.preload.json', 'tsconfig.renderer.json',
  'tsconfig.main-tests.json', 'vitest.config.ts', 'vitest.e2e.config.ts'];

const run = (cmd, args, opts = {}) =>
  execFileSync(cmd, args, {
    cwd: process.cwd(),
    env: { ...process.env, DOCKER_CLI_HINTS: 'false' },
    encoding: 'utf8',
    ...opts,
  });

const quiet = (cmd, args) => run(cmd, args, { stdio: 'ignore' });

function imageExists() {
  try {
    quiet('docker', ['image', 'inspect', IMAGE]);
    return true;
  } catch {
    return false;
  }
}

function containerRunning() {
  try {
    return run('docker', ['inspect', '-f', '{{.State.Running}}', CONTAINER]).trim() === 'true';
  } catch {
    return false;
  }
}

/** Containers of OUR image that are NOT the reused one: the host's own
 * containers are never touched. `docker ps` prints short ids, so match by
 * name rather than comparing full ids. */
function ourContainers() {
  return run('docker', ['ps', '-a', '--filter', `ancestor=${IMAGE}`, '--format', '{{.ID}} {{.Names}}'])
    .split('\n')
    .filter((line) => line && line.trim().split(/\s+/)[1] !== CONTAINER)
    .map((line) => line.trim().split(/\s+/)[0]);
}

function containerId() {
  try {
    return run('docker', ['inspect', '-f', '{{.Id}}', CONTAINER]).trim();
  } catch {
    return '';
  }
}

/** The host FineVibe app writes state.json on its own schedule, so while it is
 * running the file's mtime cannot distinguish our run from the user's app.
 * Check it only when the app is closed; always check the working tree. */
function hostAppRunning() {
  if (process.platform !== 'win32') return false;
  try {
    return run('tasklist', ['/FI', 'IMAGENAME eq FineVibe.exe'], { stdio: 'pipe' }).includes('FineVibe.exe');
  } catch {
    return false;
  }
}

function hostSnapshot() {
  const git = run('git', ['status', '--porcelain']);
  let state = 'absent';
  try {
    const s = fs.statSync(STATE_FILE);
    state = `${s.size}:${s.mtimeMs}`;
  } catch {
    /* a host without state.json is fine: still 'absent' after the run */
  }
  return { git, state };
}

const before = hostSnapshot();
console.log(`host before: git ${before.git.trim() ? 'dirty' : 'clean'}, state.json ${before.state}`);

// One container is the cap here; anything else of this image is surplus.
const surplus = ourContainers();
if (surplus.length) {
  quiet('docker', ['rm', '-f', ...surplus]);
  console.log(`swept ${surplus.length} surplus container(s)`);
}

let failed = false;
try {
  if (REBUILD || !imageExists()) {
    console.log('\n=== docker build -f Dockerfile.e2e (first run or --rebuild) ===');
    run('docker', ['build', '-f', 'Dockerfile.e2e', '-t', IMAGE, '.'], { stdio: 'inherit' });
  } else {
    console.log(`\n=== image ${IMAGE} reused (no rebuild) ===`);
  }

  if (containerRunning()) {
    console.log(`=== container ${CONTAINER} reused ===`);
  } else if (containerId()) {
    quiet('docker', ['start', CONTAINER]);
    console.log(`=== container ${CONTAINER} restarted ===`);
  } else {
    // Long-lived shell: the container is a workspace, the test run is an exec.
    quiet('docker', ['run', '-d', '--name', CONTAINER, '--network', 'none', '--shm-size', '1g',
      IMAGE, 'sh', '-c', 'while :; do sleep 3600; done']);
    console.log(`=== container ${CONTAINER} created ===`);
  }

  // Copy source in (wipe the old copy first: docker cp merges, it never deletes).
  quiet('docker', ['exec', CONTAINER, 'rm', '-rf', '/app/src', '/app/scripts']);
  for (const item of COPY) {
    const abs = path.resolve(item);
    if (!fs.existsSync(abs)) continue;
    quiet('docker', ['cp', abs, `${CONTAINER}:/app/${item}`]);
  }

  console.log('\n=== build inside the container ===');
  run('docker', ['exec', CONTAINER, 'sh', '-c', 'npm run build'], { stdio: 'inherit' });

  console.log('\n=== E2E suite inside the container ===');
  // sh -c on purpose: `xvfb-run` needs the shell around it (as PID 1 of an exec
  // form it produces nothing).
  run('docker', ['exec', CONTAINER, 'sh', '-c',
    'xvfb-run -a ./node_modules/.bin/vitest run --config vitest.e2e.config.ts'], { stdio: 'inherit' });
} catch {
  failed = true;
} finally {
  // Per-run cleanup inside the container: seeded state never survives, and the
  // next run starts from the same pristine workspace.
  quiet('docker', ['exec', CONTAINER, 'sh', '-c',
    'rm -rf /e2e/home/.finevibe /e2e/home/e2e-project /e2e/home/.config']);
  quiet('docker', ['exec', CONTAINER, 'sh', '-c', 'rm -rf /app/dist']);
}

const after = hostSnapshot();
console.log(`host after:  git ${after.git.trim() ? 'dirty' : 'clean'}, state.json ${after.state}`);

const touched = [];
if (after.git !== before.git) touched.push('working tree (git status changed)');
if (hostAppRunning()) {
  console.log('note: host FineVibe app is running, so state.json is not a clean signal; that check is skipped');
} else if (after.state !== before.state) {
  touched.push('~/.finevibe/state.json (size or mtime changed)');
}
const extra = ourContainers().length;
if (extra) touched.push(`${extra} surplus ${IMAGE} container(s)`);

if (touched.length) {
  console.error(`\nHOST IMPACTED: ${touched.join(', ')}`);
  process.exit(1);
}
console.log('\nno host impact: working tree, ~/.finevibe/state.json unchanged; one container reused');
if (failed) process.exit(1);
