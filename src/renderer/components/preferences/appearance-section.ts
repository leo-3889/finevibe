import { appState } from '../../state.js';
import { createCustomSelect, type CustomSelectInstance } from '../custom-select.js';
import { applyZoom, getZoomFactor, ZOOM_STEPS } from '../../zoom.js';
import { t } from '../../i18n.js';
import type { PreferencesContext, SectionController } from './section.js';
import { sectionDesc, subheading, toggleRow } from './shared.js';

import type { Preferences, SidebarViews } from '../../../shared/types.js';

export function createAppearanceSection(ctx: PreferencesContext): SectionController {
  let themeSelect: CustomSelectInstance | null = null;
  let zoomSelect: CustomSelectInstance | null = null;
  let zoomPrefUnsub: (() => void) | null = null;
  let sidebarCheckboxes: Record<keyof SidebarViews, HTMLInputElement> | null = null;
  let boardCardMetricsCheckbox: HTMLInputElement | null = null;
  let bidiTextCheckbox: HTMLInputElement | null = null;
  let usageLimitsCheckbox: HTMLInputElement | null = null;

  function unsubZoom() {
    zoomPrefUnsub?.();
    zoomPrefUnsub = null;
  }

  return {
    render(container) {
      if (themeSelect) themeSelect.destroy();
      if (zoomSelect) zoomSelect.destroy();

      const themeRow = document.createElement('div');
      themeRow.className = 'modal-toggle-field';
      const themeLabel = document.createElement('label');
      themeLabel.textContent = t('appearance.theme');
      themeSelect = createCustomSelect(
        'pref-theme',
        [{ value: 'dark', label: t('appearance.themeDark') }, { value: 'light', label: t('appearance.themeLight') }],
        ctx.originalTheme,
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

      const bidiText = toggleRow('pref-bidi-text', t('appearance.bidiText'), appState.preferences.bidiTextEnabled ?? false);
      bidiTextCheckbox = bidiText.checkbox;
      container.appendChild(bidiText.row);

      container.appendChild(sectionDesc(t('appearance.bidiTextDesc')));

      const usageLimits = toggleRow('pref-usage-limits', t('appearance.usageLimits'), appState.preferences.showUsageLimits ?? true);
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
        const { row, checkbox } = toggleRow(`pref-sidebar-${toggle.key}`, toggle.label, appState.sidebarView(toggle.key));
        container.appendChild(row);
        checkboxes[toggle.key] = checkbox;
      }
      sidebarCheckboxes = checkboxes;

      const boardHeading = document.createElement('div');
      boardHeading.className = 'preferences-subheading';
      boardHeading.textContent = t('appearance.board');
      container.appendChild(boardHeading);

      container.appendChild(subheading(t('appearance.board')));

      const boardMetrics = toggleRow('pref-board-card-metrics', t('appearance.showMetricsOnCards'), appState.preferences.boardCardMetrics ?? true);
      boardCardMetricsCheckbox = boardMetrics.checkbox;
      container.appendChild(boardMetrics.row);
    },

    save() {
      // One batched write (C3RP-11): per-key setPreference would persist +
      // emit 'preferences-changed' once per key, re-theming every terminal
      // each time.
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
      if (bidiTextCheckbox && bidiTextCheckbox.checked !== (appState.preferences.bidiTextEnabled ?? false)) {
        appState.setPreference('bidiTextEnabled', bidiTextCheckbox.checked);
      }
      if (usageLimitsCheckbox && usageLimitsCheckbox.checked !== (appState.preferences.showUsageLimits ?? true)) {
        appState.setPreference('showUsageLimits', usageLimitsCheckbox.checked);
      }
      if (boardCardMetricsCheckbox && boardCardMetricsCheckbox.checked !== (appState.preferences.boardCardMetrics ?? true)) {
        patch.boardCardMetrics = boardCardMetricsCheckbox.checked;
      }
      appState.setPreferences(patch);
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
      bidiTextCheckbox = null;
      usageLimitsCheckbox = null;
    },
  };
}
