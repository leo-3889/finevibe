/**
 * E2E harness entry. Electron runs THIS file as the main script: it boots the
 * real app main module, reads a scenario from `$HOME/e2e-scenario.json`, runs
 * the scenario's JS in the live renderer, prints one `E2E_RESULT=` line, quits.
 *
 * A scenario file is `{ "js": "<expression evaluated in the renderer>" }`. The
 * test owns the seed (state.json) and the scenario JS; the harness owns only
 * the boot and the result channel.
 *
 * Why a harness instead of Playwright's `_electron`: Playwright attaches to a
 * minimal Electron app in this container, but against this app its window
 * management and `evaluate` channel go inert, so the read happens inside the
 * app process.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { app, BrowserWindow } = require('electron');

const SCENARIO_FILE = path.join(os.homedir(), 'e2e-scenario.json');
const SCENARIO_TIMEOUT_MS = 30_000;
const WINDOW_WAIT_MS = 30_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const emit = (payload) => console.log(`E2E_RESULT=${JSON.stringify(payload)}`);

// Boot the real app: app:// scheme, single-instance lock, full boot phase.
require(path.join(__dirname, '..', '..', 'dist', 'main', 'main', 'main.js'));

function readScenario() {
  try {
    const raw = fs.readFileSync(SCENARIO_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    return typeof parsed?.js === 'string' ? parsed.js : null;
  } catch {
    return null;
  }
}

async function run() {
  await app.whenReady();
  let win = null;
  for (let i = 0; i < WINDOW_WAIT_MS / 100 && !win; i++) {
    win = BrowserWindow.getAllWindows()[0] ?? null;
    if (!win) await sleep(100);
  }
  if (!win) {
    emit({ error: 'no BrowserWindow' });
    app.quit();
    return;
  }

  const js = readScenario();
  if (js === null) {
    emit({ error: 'no scenario file or no js field' });
    app.quit();
    return;
  }

  try {
    const value = await Promise.race([
      win.webContents.executeJavaScript(js),
      sleep(SCENARIO_TIMEOUT_MS).then(() => ({ error: 'scenario timed out' })),
    ]);
    emit({ value });
  } catch (err) {
    emit({ error: String(err && err.message) });
  }
  app.quit();
}

void run();
