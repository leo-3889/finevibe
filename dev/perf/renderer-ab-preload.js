// Stub backend for renderer-ab.js. Every `on*` returns an unsubscriber and records its callback
// (scenarios push events through window.__bench.emit); every other call resolves to a benign value.
'use strict';
const PROJECTS = 12, SESSIONS = 5;
const uid = (i, j) => `00000000-0000-4000-8000-${String(i).padStart(6, '0')}${String(j).padStart(6, '0')}`;
const projects = Array.from({ length: PROJECTS }, (_, i) => ({
  id: uid(i, 0), name: `project-${i}`, path: `C:\\bench\\project-${i}`,
  sessions: Array.from({ length: SESSIONS }, (_, j) => ({ id: uid(i, j + 1), name: `session ${i}.${j}`, providerId: 'claude', cliSessionId: null, createdAt: '2026-01-01T00:00:00Z' })),
  activeSessionId: uid(i, 1), sessionHistory: [],
  layout: { mode: 'tabs', splitPanes: [], splitDirection: 'horizontal' },
}));
const state = { version: 1, projects, activeProjectId: projects[0].id, preferences: { soundOnSessionWaiting: false, debugMode: false, locale: 'en' } };
const caps = { sessionResume: true, costTracking: true, contextWindow: true, hookStatus: true, configReading: true, shiftEnterNewline: true, pendingPromptTrigger: 'startup-arg', planModeArg: '--x', selfTitles: false, polledStatus: false };
const listeners = {};
let finish;
const bench = {
  projects, calls: {}, writes: 0,
  done: new Promise((r) => { finish = r; }),
  emit: (ch, ...a) => { for (const cb of listeners[ch] || []) cb(...a); },
  channels: () => Object.keys(listeners),
};
window.__bench = bench;
const answers = {
  'store.load': () => state,
  'store.saveSync': () => true,
  'provider.listProviders': () => [{ id: 'claude', displayName: 'Claude Code', binaryName: 'claude', capabilities: caps, defaultContextWindowSize: 200000 }],
  'provider.checkBinary': () => ({ ok: true, message: '' }),
  'app.getVersion': () => '0.0.0',
  'git.getStatus': () => ({ isGitRepo: true, branch: 'main', ahead: 0, behind: 0, staged: 0, modified: 0, untracked: 0, conflicted: 0 }),
};
const sync = new Set(['store.saveSync', 'store.flushSync', 'perf.reportBoot', 'perf.reportPaint', 'zoom.get', 'zoom.getFactor']);
const make = (ns) => new Proxy({}, {
  get(_t, m) {
    if (typeof m !== 'string') return undefined;
    const key = `${ns}.${m}`;
    if (key === 'app.platform' || key === 'os.platform') return 'win32';
    return (...a) => {
      bench.calls[key] = (bench.calls[key] || 0) + 1;
      if (/^on[A-Z]/.test(m)) { const cb = a.find((x) => typeof x === 'function'); (listeners[key] ??= []).push(cb); return () => {}; }
      if (key === 'perf.reportBoot') {
        const init = a[0];
        const fcp = () => performance.getEntriesByName('first-contentful-paint')[0]?.startTime;
        const poll = () => (fcp() === undefined ? setTimeout(poll, 5) : finish({ init, fcp: fcp() }));
        poll(); return undefined;
      }
      if (sync.has(key)) return answers[key]?.();
      const v = answers[key]?.(...a);
      if (v !== undefined) return Promise.resolve(v);
      return Promise.resolve(/^(list|get.*s$|read(dir|Dir)|discover)/.test(m) ? [] : undefined);
    };
  },
});
const spaces = {};
window.finevibe = new Proxy({}, { get: (_t, ns) => (typeof ns === 'string' ? (spaces[ns] ??= make(ns)) : undefined) });
