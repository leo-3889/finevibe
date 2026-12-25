import { appState } from '../../state.js';
import { createCustomSelect, type CustomSelectInstance } from '../custom-select.js';
import { applyZoom, getZoomFactor, ZOOM_STEPS } from '../../zoom.js';
import { t } from '../../i18n.js';
import type { PreferencesContext, SectionController } from './section.js';
import { sectionDesc, subheading, toggleRow } from './shared.js';

import type { Preferences, ActiveSessionStatuses, SidebarViews } from '../../../shared/types.js';
import { DEFAULT_ACTIVE_SESSION_STATUSES } from '../active-sessions-panel.js';

export function createAppearanceSection(ctx: PreferencesContext): SectionController {
  let themeSelect: CustomSelectInstance | null = null;
  let zoomSelect: CustomSelectInstance | null = null;
  let zoomPrefUnsub: (() => void) | null = null;
  let sidebarCheckboxes: Record<keyof SidebarViews, HTMLInputElement> | null = null;
  let statusCheckboxes: Record<keyof ActiveSessionStatuses, HTMLInputElement> | null = null;
  let boardCardMetricsCheckbox: HTMLInputElement | null = null;
  let bidiTextCheckbox: HTMLInputElement | null = null;
  let usageLimitsCheckbox: HTMLInputElement | null = null;

  function unsubZoom() {
    zoomPrefUnsub?.();
    zoomPrefUnsub = null;
  }

  /** What the controls hold now; empty before the first render. */
  function collect(): Partial<Preferences> {
    const patch: Partial<Preferences> = {};
    if (themeSelect) patch.theme = themeSelect.getValue() as 'dark' | 'light';
    if (sidebarCheckboxes) {
      patch.sidebarViews = {
        gitPanel: sidebarCheckboxes.gitPanel.checked,
        sessionHistory: sidebarCheckboxes.sessionHistory.checked,
        discussions: sidebarCheckboxes.discussions.checked,
        fileTree: sidebarCheckboxes.fileTree.checked,
        activeSessions: sidebarCheckboxes.activeSessions.checked,
      };
    }
    if (statusCheckboxes) {
      patch.activeSessionStatuses = {
        working: statusCheckboxes.working.checked,
        waiting: statusCheckboxes.waiting.checked,
        input: statusCheckboxes.input.checked,
        completed: statusCheckboxes.completed.checked,
        ready: statusCheckboxes.ready.checked,
        stopped: statusCheckboxes.stopped.checked,
      };
    }
    if (bidiTextCheckbox) {
      patch.bidiTextEnabled = bidiTextCheckbox.checked;
    }
    if (usageLimitsCheckbox && usageLimitsCheckbox.checked !== (appState.preferences.showUsageLimits ?? true)) {
      patch.showUsageLimits = usageLimitsCheckbox.checked;
    }
    if (boardCardMetricsCheckbox && boardCardMetricsCheckbox.checked !== (appState.preferences.boardCardMetrics ?? true)) {
      patch.boardCardMetrics = boardCardMetricsCheckbox.checked;
    }
    return patch;
  }

  return {
    render(container) {
      // Rendered again on every visit and language change: keep edits not saved yet.
      const edits = collect();
      const prefs: Preferences = { ...appState.preferences, ...edits };
      if (themeSelect) themeSelect.destroy();
      if (zoomSelect) zoomSelect.destroy();

      const themeRow = document.createElement('div');
      themeRow.className = 'modal-toggle-field';
      const themeLabel = document.createElement('label');
      themeLabel.textContent = t('appearance.theme');
      themeSelect = createCustomSelect(
        'pref-theme',
        [{ value: 'dark', label: t('appearance.themeDark') }, { value: 'light', label: t('appearance.themeLight') }],
        edits.theme ?? ctx.originalTheme,
        (value) => { document.documentElement.dataset.theme = value; },
      );
      themeRow.appendChild(themeLabel);
      themeRow.appendChild(themeSelect.element);
      container.appendChild(themeRow);

      const zoomRow = document.createElement('div');
      zoomRow.className = 'modal-toggle-field';
      const zoomLabel = document.createElement('label');
      zoomLabel.textContent = t('appearance.zoom');
      const zoomOptions = ZOOM_STEPS.map((v) => ({ value: String(v), label: `${Math.round(v * 100)}%` }));
      zoomSelect = createCustomSelect('pref-zoom', zoomOptions, String(getZoomFactor()), (value) => {
        const n = parseFloat(value);
        if (!Number.isNaN(n)) applyZoom(n);
      });
      zoomRow.appendChild(zoomLabel);
      zoomRow.appendChild(zoomSelect.element);
      container.appendChild(zoomRow);

      unsubZoom();
      zoomPrefUnsub = appState.on('preferences-changed', () => {
        zoomSelect?.setValue(String(getZoomFactor()));
      });

      container.appendChild(subheading(t('appearance.terminal')));

      const bidiText = toggleRow('pref-bidi-text', t('appearance.bidiText'), prefs.bidiTextEnabled ?? false);
      bidiTextCheckbox = bidiText.checkbox;
      container.appendChild(bidiText.row);

      container.appendChild(sectionDesc(t('appearance.bidiTextDesc')));

      const usageLimits = toggleRow('pref-usage-limits', t('appearance.usageLimits'), prefs.showUsageLimits ?? true);
      usageLimitsCheckbox = usageLimits.checkbox;
      container.appendChild(usageLimits.row);

      container.appendChild(sectionDesc(t('appearance.usageLimitsDesc')));

      container.appendChild(subheading(t('appearance.sidebarViews')));

      const toggles: { key: keyof SidebarViews; label: string }[] = [
        { key: 'fileTree', label: t('appearance.fileTree') },
        { key: 'gitPanel', label: t('appearance.gitPanel') },
        { key: 'sessionHistory', label: t('appearance.sessionHistory') },
        { key: 'discussions', label: t('appearance.discussions') },
        { key: 'activeSessions', label: t('appearance.activeSessions') },
      ];

      const checkboxes = {} as Record<keyof SidebarViews, HTMLInputElement>;
      for (const toggle of toggles) {
        const { row, checkbox } = toggleRow(`pref-sidebar-${toggle.key}`, toggle.label, edits.sidebarViews?.[toggle.key] ?? appState.sidebarView(toggle.key));
        container.appendChild(row);
        checkboxes[toggle.key] = checkbox;
      }
      sidebarCheckboxes = checkboxes;

      container.appendChild(subheading(t('appearance.activeSessionStatuses')));

      const statusToggles: { key: keyof ActiveSessionStatuses; label: string }[] = [
        { key: 'working', label: t('help.status.working') },
        { key: 'input', label: t('help.status.input') },
        { key: 'waiting', label: t('help.status.waiting') },
        { key: 'completed', label: t('help.status.completed') },
        { key: 'ready', label: t('help.status.ready') },
        { key: 'stopped', label: t('help.status.stopped') },
      ];

      const activeStatuses = prefs.activeSessionStatuses ?? DEFAULT_ACTIVE_SESSION_STATUSES;
      const statusBoxes = {} as Record<keyof ActiveSessionStatuses, HTMLInputElement>;
      for (const toggle of statusToggles) {
        const { row, checkbox } = toggleRow(`pref-active-status-${toggle.key}`, toggle.label, activeStatuses[toggle.key]);
        container.appendChild(row);
        statusBoxes[toggle.key] = checkbox;
      }
      statusCheckboxes = statusBoxes;

      container.appendChild(subheading(t('appearance.board')));

      const boardMetrics = toggleRow('pref-board-card-metrics', t('appearance.showMetricsOnCards'), prefs.boardCardMetrics ?? true);
      boardCardMetricsCheckbox = boardMetrics.checkbox;
      container.appendChild(boardMetrics.row);
    },

    save() {
      // One batched write (C3RP-11): per-key setPreference would persist +
      // emit 'preferences-changed' once per key, re-theming every terminal
      // each time.
      appState.setPreferences(collect());
    },

    onLeave() {
      unsubZoom();
    },

    destroy() {
      unsubZoom();
      if (themeSelect) themeSelect.destroy();
      if (zoomSelect) zoomSelect.destroy();
      themeSelect = null;
      zoomSelect = null;
      sidebarCheckboxes = null;
      statusCheckboxes = null;
      boardCardMetricsCheckbox = null;
      bidiTextCheckbox = null;
      usageLimitsCheckbox = null;
    },
  };
}
