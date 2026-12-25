import { appState } from '../state.js';
import { Preferences, ProjectRecord } from '../../shared/types.js';
import { getStatus, SessionStatus, onChange as onActivityChange, STATUS_GLYPH } from '../session-activity.js';
import { STATUS_PRIORITY } from '../project-status.js';
import { isCliSession } from '../session-utils.js';
import { esc } from '../dom-utils.js';
import { t } from '../i18n.js';

export interface ActiveSessionRow {
  projectId: string;
  projectName: string;
  /** The project is starred (`ProjectRecord.favorite`); its rows sort first. */
  favorite: boolean;
  sessionId: string;
  sessionName: string;
  status: SessionStatus;
}

type ActiveStatusConfig = NonNullable<Preferences['activeSessionStatuses']>;

/**
 * Every `SessionStatus` the panel can list, and the canonical default set. All
 * six are keys so no status is unlistable; the defaults decide what a fresh
 * install shows (`working`/`input`/`completed` on, `waiting`/`ready`/`stopped` off).
 */
export const ACTIVE_STATUS_KEYS = ['working', 'waiting', 'input', 'completed', 'ready', 'stopped'] as const;
export const DEFAULT_ACTIVE_SESSION_STATUSES: ActiveStatusConfig = {
  working: true,
  waiting: false,
  input: true,
  completed: true,
  ready: false,
  stopped: false,
};

/** Resolve the configured set of statuses that count as "active". */
export function resolveActiveStatuses(
  prefs: Pick<Preferences, 'activeSessionStatuses'>,
): Set<SessionStatus> {
  const cfg = prefs.activeSessionStatuses ?? DEFAULT_ACTIVE_SESSION_STATUSES;
  return new Set(ACTIVE_STATUS_KEYS.filter((k) => cfg[k]));
}

/**
 * Pure selector: gather every open CLI session whose live status is in
 * `activeStatuses`, ordered starred projects first, then by urgency
 * (`STATUS_PRIORITY`), then project name, then session name. Starring only
 * reorders: it never lists a session the status filter hides. Live status is display and ordering; the configured set
 * decides which statuses are listed at all (an empty set hides the section).
 * DOM-free so it can be unit-tested. */
export function selectActiveSessions(
  projects: ProjectRecord[],
  statusOf: (sessionId: string) => SessionStatus,
  activeStatuses: Set<SessionStatus>,
): ActiveSessionRow[] {
  const rows: ActiveSessionRow[] = [];
  for (const project of projects) {
    for (const session of project.sessions) {
      if (!isCliSession(session)) continue;
      const status = statusOf(session.id);
      if (!activeStatuses.has(status)) continue;
      rows.push({
        projectId: project.id,
        projectName: project.name,
        favorite: project.favorite === true,
        sessionId: session.id,
        sessionName: session.name,
        status,
      });
    }
  }
  rows.sort((a, b) => {
    // Starred projects first; the order below holds inside each group.
    const fav = Number(b.favorite) - Number(a.favorite);
    if (fav !== 0) return fav;
    // Every state is in STATUS_PRIORITY now; the -1 fallback only covers a state
    // added to SessionStatus without being added there.
    const rank = (s: SessionStatus) => {
      const i = STATUS_PRIORITY.indexOf(s);
      return i === -1 ? STATUS_PRIORITY.length : i;
    };
    const pa = rank(a.status);
    const pb = rank(b.status);
    if (pa !== pb) return pa - pb;
    // starred → urgency → project → session
    const pn = a.projectName.localeCompare(b.projectName);
    if (pn !== 0) return pn;
    return a.sessionName.localeCompare(b.sessionName);
  });
  return rows;
}

let containerEl: HTMLElement | null = null;

/** Rebuild the sidebar Active Sessions section from current state. */
function renderActiveSessions(): void {
  if (!containerEl) return;

  // Never wipe DOM mid-selection (mirrors the ui-dev re-render guard).
  const sel = window.getSelection();
  if (sel && sel.rangeCount > 0 && !sel.isCollapsed && containerEl.contains(sel.anchorNode)) {
    return;
  }

  const enabled = appState.sidebarView('activeSessions') && appState.projects.length > 1;
  const rows = enabled
    ? selectActiveSessions(appState.projects, getStatus, resolveActiveStatuses(appState.preferences))
    : [];

  if (rows.length === 0) {
    containerEl.classList.add('hidden');
    containerEl.innerHTML = '';
    return;
  }

  containerEl.classList.remove('hidden');
  const body = rows.map((row) => rowHtml(row)).join('');
  // pi-lens-ignore: xss-innerhtml, slop, no-inner-html
  containerEl.innerHTML = `
    <div class="active-sessions-header">
      <span class="active-sessions-title">${esc(t('sidebar.activeSessions.title'))}</span>
      <span class="active-sessions-count">${rows.length}</span>
    </div>
    <div class="active-sessions-list">
      ${body}
    </div>
  `;
}

/** One panel row: status glyph, session, project (★ before a starred project). */
function rowHtml(row: ActiveSessionRow): string {
  // The bare project name. There is no host or remote branch here: multi-host
  // SSH was extracted out of the product, and this row never carried a suffix.
  const title = row.projectName;
  // Decorative marker, not a toggle: a click falls through to the row handler.
  const label = row.favorite ? t('sidebar.activeSessions.starredProject') : '';
  const star = row.favorite
    ? `<span class="active-session-favorite" role="img" aria-label="${esc(label)}" title="${esc(label)}">★</span>`
    : '';
  return `
    <div class="active-session-row" data-project-id="${esc(row.projectId)}" data-session-id="${esc(row.sessionId)}" title="${esc(title)}">
      <span class="project-status ${row.status}" aria-hidden="true">${STATUS_GLYPH[row.status]}</span>
      <span class="active-session-name">${esc(row.sessionName)}</span>
      <span class="active-session-project">${star}<span class="active-session-project-name">${esc(row.projectName)}</span></span>
    </div>
  `;
}

// Coalesce the many event sources that can invalidate the panel into a single
// rebuild per frame — a burst (e.g. state-loaded plus a wave of session-added)
// collapses to one render.
let renderScheduled = false;
function scheduleRender(): void {
  if (renderScheduled) return;
  renderScheduled = true;
  requestAnimationFrame(() => {
    renderScheduled = false;
    renderActiveSessions();
  });
}

/** Wire the sidebar Active Sessions section; call once at startup. */
export function initActiveSessions(): void {
  containerEl = document.getElementById('sidebar-active-sessions');
  if (!containerEl) return;

  // One delegated click listener survives every innerHTML rebuild.
  containerEl.addEventListener('click', (e) => {
    const row = (e.target as HTMLElement).closest<HTMLElement>('.active-session-row');
    const projectId = row?.dataset.projectId;
    const sessionId = row?.dataset.sessionId;
    if (!projectId || !sessionId) return;
    appState.setActiveProject(projectId);
    appState.setActiveSession(projectId, sessionId);
  });

  onActivityChange(scheduleRender);
    for (const event of [
    'session-added',
    'session-removed',
    'session-changed',
    'project-added',
    'project-changed',
    'project-removed',
    'state-loaded',
    'preferences-changed',
  ] as const) {
    appState.on(event, scheduleRender);
  }

  renderActiveSessions();
}
