import type { Preferences } from './types';

/**
 * SA-P2-6: the single reconciled defaults object shared by main's `store.ts`
 * and the renderer's `state.ts`. Before this, two near-duplicates drifted
 * (main-only vs renderer-only keys), so the same preference could read a
 * different default on each side of the IPC boundary whenever a state file
 * omitted `preferences`.
 *
 * SA-P2-3: `locale` is deliberately ABSENT. Both old defaults hardcoded
 * `locale: 'en'`, which made the `saved ?? resolveSystemLocale(...)` fallback
 * (renderer/index.ts) dead code — a zh-CN system booted English. The locale
 * is resolved from the system on first launch and persisted then (index.ts
 * initI18n), never defaulted here.
 */
export const DEFAULT_PREFERENCES: Preferences = {
  soundOnSessionWaiting: true,
  notificationsDesktop: true,
  debugMode: false,
  sessionHistoryEnabled: true,
  insightsEnabled: true,
  autoTitleEnabled: true,
  confirmCloseWorkingSession: true,
  // Lead review (I3): ON by default, so enabling a lead with `reviewMode:
  // 'on-complete'` is the only switch a project needs. The project gate is
  // `lead.enabled`, so this default costs nothing for a project with no lead.
  leadReviewsEnabled: true,
  copyOnSelect: false,
  // RTL terminals (upstream #bidi): off by default — it forces the DOM renderer.
  bidiTextEnabled: false,
  // Plan usage limits (5h/7d or gateway spend) in the session status rail. On:
  // the meter only renders when Claude actually reports `rate_limits`, so a
  // default-on costs nothing for accounts that never send them.
  showUsageLimits: true,
  zoomFactor: 1.0,
  readinessExcludedProviders: [],
  sidebarViews: { gitPanel: true, sessionHistory: true, discussions: true, fileTree: true, activeSessions: true },
  // Which statuses the Active Sessions sidebar section lists. `waiting`, `idle`
  // and `stopped` are off by default (upstream 11eecaf8 for `waiting`); all six
  // are configurable, the defaults are what a fresh install has always shown.
  activeSessionStatuses: { working: true, waiting: false, input: true, completed: true, idle: false, stopped: false },
  boardCardMetrics: true,
  tuiMouseMode: false,
  defaultProjectsFolder: '',
};
