/**
 * Contained E2E set: the sessions header, the hydrate contract, tab activation
 * and a rename round-trip, all against the real app in the Docker container.
 *
 * Container-only by construction. The guard refuses to run on the host, because
 * this launches the real app: on the host it would read (and rewrite) the live
 * `~/.finevibe/state.json`, take the real single-instance lock and need your
 * display. Inside `Dockerfile.e2e` there is a private HOME, a private userData
 * dir (Electron's lock is scoped to it) and Xvfb.
 *
 * Each spec seeds `state.json`, writes a scenario JS file and lets
 * `harness-main.cjs` boot the app and evaluate that JS in the live renderer.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';

const GUARD = 'FINEVIBE_E2E_CONTAINED';
if (process.env[GUARD] !== '1') {
  throw new Error(
    `refusing to run outside the container: set ${GUARD}=1 (npm run test:e2e:docker does this)`,
  );
}

const APP_ROOT = process.cwd();
const HOME = os.homedir();
const STATE_DIR = path.join(HOME, '.finevibe');
const STATE_FILE = path.join(STATE_DIR, 'state.json');
const PROJECT_DIR = path.join(HOME, 'e2e-project');
const SCENARIO_FILE = path.join(HOME, 'e2e-scenario.json');
const HARNESS = path.join(APP_ROOT, 'src', 'e2e', 'harness-main.cjs');
const ELECTRON = path.join(APP_ROOT, 'node_modules', 'electron', 'dist', 'electron');
const CREATED_AT = '2026-01-01T00:00:00.000Z';
const RESULT_PREFIX = 'E2E_RESULT=';

interface SeedSession {
  id: string;
  name: string;
  type?: 'kanban' | 'team' | 'remote-terminal';
  providerId?: string;
}

function tabSession(over: SeedSession) {
  return {
    name: over.name,
    id: over.id,
    ...(over.type ? { type: over.type } : {}),
    ...(over.providerId ? { providerId: over.providerId } : {}),
    cliSessionId: null,
    createdAt: CREATED_AT,
  };
}

/**
 * Write the state.json the app boots from. `activeSessionId` is always a
 * project tool, so boot never spawns a CLI (no provider binary exists in the
 * image; a spawn is not what these specs measure).
 */
function seedState(sessions: SeedSession[], activeSessionId: string): void {
  fs.rmSync(STATE_DIR, { recursive: true, force: true });
  fs.rmSync(PROJECT_DIR, { recursive: true, force: true });
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.mkdirSync(PROJECT_DIR, { recursive: true });
  const project = {
    id: 'p-e2e',
    name: 'E2E',
    path: PROJECT_DIR,
    sessions: sessions.map(tabSession),
    activeSessionId,
    layout: { mode: 'tabs', splitPanes: [], splitDirection: 'horizontal' },
  };
  fs.writeFileSync(
    STATE_FILE,
    JSON.stringify({ version: 1, projects: [project], activeProjectId: 'p-e2e', starPromptDismissed: true }),
  );
}

/** Run a scenario in the real app; return whatever its JS produced. */
function runScenario(js: string): Promise<unknown> {
  fs.writeFileSync(SCENARIO_FILE, JSON.stringify({ js }));
  return new Promise((resolve, reject) => {
    const child = spawn(
      ELECTRON,
      // --no-sandbox: the image runs as root. --disable-dev-shm-usage: Docker's
      // 64 MiB /dev/shm is too small for Chromium. --disable-gpu: no GPU here.
      ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', HARNESS],
      { cwd: APP_ROOT },
    );
    let out = '';
    let payload: { value?: unknown; error?: string } | null = null;
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      fn();
    };
    child.stdout.on('data', (chunk) => {
      out += String(chunk);
      const line = out.split('\n').find((l) => l.startsWith(RESULT_PREFIX));
      if (!line || payload) return;
      try {
        payload = JSON.parse(line.slice(RESULT_PREFIX.length));
      } catch (err) {
        finish(() => reject(err));
      }
    });
    child.stderr.on('data', (chunk) => {
      out += String(chunk);
    });
    // Resolve on EXIT, not on the result line: the app persists state.json while
    // it quits, and the next spec seeds a new file. Overlapping runs let one
    // app's quit-write land on the next spec's seed.
    child.on('exit', (code) => {
      if (payload?.error) return finish(() => reject(new Error(payload?.error)));
      if (payload) return finish(() => resolve(payload?.value));
      finish(() => reject(new Error(`harness exited (${code}) without a result:\n${out.slice(-2000)}`)));
    });
    setTimeout(() => finish(() => reject(new Error(`harness timed out:\n${out.slice(-2000)}`))), 90_000);
  });
}

/** The strip's tab ids, in DOM order. */
const READ_IDS = `Array.from(document.querySelectorAll('#tab-list .tab-item'), (el) => el.dataset.sessionId)`;

beforeEach(() => {
  fs.rmSync(SCENARIO_FILE, { force: true });
});

describe('sessions header', () => {
  it('pins kanban and team as the first two tabs', async () => {
    seedState(
      [
        { id: 's-team', name: 'E2E - Team', type: 'team' },
        { id: 's-cli', name: 'Session 1', providerId: 'claude' },
        { id: 's-kanban', name: 'E2E - Kanban', type: 'kanban' },
      ],
      's-kanban',
    );
    expect(await runScenario(`new Promise((res) => {
      const read = ${READ_IDS};
      if (read.length > 0) return res(read);
      const t = setInterval(() => { const ids = ${READ_IDS}; if (ids.length > 0) { clearInterval(t); res(ids); } }, 100);
      setTimeout(() => { clearInterval(t); res(${READ_IDS}); }, 20000);
    })`)).toEqual(['s-kanban', 's-team', 's-cli']);
  });

  it('marks the seeded active tab active', async () => {
    seedState(
      [
        { id: 's-kanban', name: 'E2E - Kanban', type: 'kanban' },
        { id: 's-team', name: 'E2E - Team', type: 'team' },
      ],
      's-kanban',
    );
    expect(await runScenario(`new Promise((res) => {
      const t = setInterval(() => {
        const active = document.querySelector('#tab-list .tab-item.active');
        if (active) {
          clearInterval(t);
          res({
            active: active.dataset.sessionId,
            ariaSelected: document.querySelector('#tab-list .tab-item[aria-selected="true"]')?.dataset.sessionId,
          });
        }
      }, 100);
      setTimeout(() => { clearInterval(t); res({ active: null }); }, 20000);
    })`)).toEqual({ active: 's-kanban', ariaSelected: 's-kanban' });
  });

  it('drops a resurrected remote-terminal tab at hydrate', async () => {
    seedState(
      [
        { id: 's-remote', name: 'Remote: old share', type: 'remote-terminal' },
        { id: 's-team', name: 'E2E - Team', type: 'team' },
        { id: 's-kanban', name: 'E2E - Kanban', type: 'kanban' },
      ],
      's-kanban',
    );
    expect(await runScenario(`new Promise((res) => {
      const t = setInterval(() => { const ids = ${READ_IDS}; if (ids.length > 0) { clearInterval(t); res(ids); } }, 100);
      setTimeout(() => { clearInterval(t); res(${READ_IDS}); }, 20000);
    })`)).toEqual(['s-kanban', 's-team']);
  });

  it('renames a CLI tab and persists the new name', async () => {
    seedState(
      [
        { id: 's-kanban', name: 'E2E - Kanban', type: 'kanban' },
        { id: 's-cli', name: 'Session 1', providerId: 'claude' },
      ],
      's-kanban',
    );
    const renamed = await runScenario(`new Promise((res) => {
      // The renderer paints after boot, so wait for the tab before driving it.
      const wait = setInterval(() => {
        const tab = document.querySelector('.tab-item[data-session-id="s-cli"]');
        if (!tab) return;
        clearInterval(wait);
        tab.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
        setTimeout(() => {
          const input = document.querySelector('.tab-item[data-session-id="s-cli"] .tab-name input');
          if (!input) return res({ error: 'no rename input' });
          input.value = 'Renamed by E2E';
          input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
          setTimeout(() => res({
            name: document.querySelector('.tab-item[data-session-id="s-cli"] .tab-name')?.textContent?.trim(),
            inputGone: !document.querySelector('.tab-item[data-session-id="s-cli"] .tab-name input'),
          }), 600);
        }, 250);
      }, 100);
      setTimeout(() => { clearInterval(wait); res({ error: 'no cli tab' }); }, 20000);
    })`);
    expect(renamed).toEqual({ name: 'Renamed by E2E', inputGone: true });

    // The rename rode IPC to main's state store: the file on disk carries it.
    const persisted = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    const cli = persisted.projects[0].sessions.find((s: { id: string }) => s.id === 's-cli');
    expect(cli.name).toBe('Renamed by E2E');
  });

  it('clicking the kanban tab activates it and mounts the board pane', async () => {
    seedState(
      [
        { id: 's-team', name: 'E2E - Team', type: 'team' },
        { id: 's-kanban', name: 'E2E - Kanban', type: 'kanban' },
      ],
      's-team',
    );
    expect(await runScenario(`new Promise((res) => {
      // Wait for the strip, then click the kanban tab.
      const wait = setInterval(() => {
        const tab = document.querySelector('.tab-item[data-session-id="s-kanban"]');
        if (!tab) return;
        clearInterval(wait);
        tab.click();
      }, 100);
      const t = setInterval(() => {
        const active = document.querySelector('#tab-list .tab-item.active')?.dataset.sessionId;
        const panes = document.querySelectorAll('.kanban-pane').length;
        if (active === 's-kanban' && panes > 0) { clearInterval(t); clearInterval(wait); res({ active, panes }); }
      }, 100);
      setTimeout(() => {
        clearInterval(t);
        clearInterval(wait);
        res({ active: document.querySelector('#tab-list .tab-item.active')?.dataset.sessionId, panes: document.querySelectorAll('.kanban-pane').length });
      }, 20000);
    })`)).toEqual({ active: 's-kanban', panes: 1 });
  });
});
